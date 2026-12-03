// SPDX-License-Identifier: AGPL-3.0-only
// The one write path to an entity's books regime (#1403, slice B1) on PostgreSQL 17: ludy_finance.legal_entity_books is closed to every runtime role, and the only way to add or remove a row is the pair of SECURITY DEFINER
// functions set_books_regime and cancel_books_regime. They keep the owner of lock_period and unlock_period (not ludy_definer_tenant, whose other functions would gain books writes), pin their search_path, and are
// executable by the tenant role alone. An owner is the only role that may choose (an owner or an admin may take a choice back); a member, a viewer, an actor that is not a person and a call with no org context are refused
// before anything is read.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the books regime has one write path, and only an owner opens it (#1403 slice B1)', () => {
  const dbName = `ludy_test_books_write_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgId = '';
  const who = { owner: '', admin: '', member: '', viewer: '' };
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

  // Runs fn as a login role after entering a context when one is given; always rolled back.
  async function inContext<T>(url: string, enter: ((c: pg.Client) => Promise<unknown>) | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      if (enter) await enter(c);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  const asMember = <T>(userId: string, fn: (c: pg.Client) => Promise<T>) =>
    inContext(appUrl, (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]), fn);
  const asSystem = <T>(fn: (c: pg.Client) => Promise<T>) => inContext(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]), fn);
  // The SQLSTATE and message of a refusal, or 'ok'.
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (error: { code?: string; message?: string }) => `${error.code ?? '?'} ${error.message ?? ''}`.trim(),
    );
  const set = (c: pg.Client) => c.query(`SELECT ludy_finance.set_books_regime(NULL, '2040-01-01'::date)`);
  const revert = (c: pg.Client) => c.query(`SELECT ludy_finance.revert_books_regime(NULL, '2041-01-01'::date)`);
  const cancel = (c: pg.Client) => c.query(`SELECT ludy_finance.cancel_books_regime(NULL, '2040-01-01'::date)`);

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
    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' })] });
    for (const key of Object.keys(who) as Array<keyof typeof who>) {
      who[key] = await upsertIdentity(db, { issuer: 'books-write-path', subject: key, email: `${key}@books-write-path.test`, name: null });
    }
    ({ orgId } = await createOrg(runtime, asUser(who.owner), 'Công ty một đường ghi'));
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgId, who.admin, who.member, who.viewer]),
    );
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps the owner of lock_period and unlock_period, pins the search_path, and grants EXECUTE to the tenant role alone', async () => {
    const rows = await admin(async (c) =>
      (
        await c.query<{ name: string; definer: boolean; owner: string; config: string[] | null }>(
          `SELECT p.proname AS name, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'ludy_finance' AND p.proname IN ('set_books_regime', 'cancel_books_regime', 'unlock_period')
           ORDER BY p.proname, p.pronargs`,
        )
      ).rows,
    );
    const books = rows.filter((r) => r.name !== 'unlock_period');
    expect(books.map((r) => r.name)).toEqual(['cancel_books_regime', 'set_books_regime']);
    const lockOwner = rows.find((r) => r.name === 'unlock_period')?.owner;
    expect(lockOwner).toBeTruthy();
    for (const fn of books) {
      expect(fn.definer, fn.name).toBe(true);
      expect(fn.owner, fn.name).toBe(lockOwner);
      expect(fn.owner, fn.name).not.toMatch(/definer_tenant|_app$|_worker$|_tenant$/);
      expect(fn.config, fn.name).toEqual(['search_path=pg_catalog, pg_temp']);
    }
    // The grants on the function itself (its ACL), not has_function_privilege: ludy_definer_tenant is a member of ludy_tenant
    // (20261014090000), so it reaches every tenant grant by inheritance, as for lock_period and unlock_period.
    for (const signature of ['ludy_finance.set_books_regime(uuid,date)', 'ludy_finance.cancel_books_regime(uuid,date)']) {
      const grantees = await admin(async (c) =>
        (
          await c.query<{ grantee: string; privilege: string }>(
            `SELECT CASE WHEN a.grantee = 0 THEN 'public' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type AS privilege
             FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
             WHERE p.oid = $1::regprocedure AND a.grantee <> p.proowner
             ORDER BY 1, 2`,
            [signature],
          )
        ).rows,
      );
      expect(grantees.map((g) => [g.grantee, g.privilege]), signature).toEqual([['ludy_tenant', 'EXECUTE']]);
    }
  });

  it('keeps the pending-proposal helper of the two functions out of every role\'s reach', async () => {
    const grants = await admin(async (c) =>
      (
        await c.query<{ role: string; can: boolean }>(
          `SELECT r.role, has_function_privilege(r.role, 'ludy_finance.books_pending_proposals(uuid,uuid,date)', 'EXECUTE') AS can
           FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)`,
        )
      ).rows,
    );
    expect(grants.filter((g) => g.can).map((g) => g.role)).toEqual([]);
  });

  it('lets no runtime role insert, update or delete a books row, ludy_definer_tenant included', async () => {
    const privileges = await admin(async (c) =>
      (
        await c.query<{ role: string; privilege: string; can: boolean }>(
          `SELECT r.role, p.privilege, has_table_privilege(r.role, 'ludy_finance.legal_entity_books', p.privilege) AS can
           FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)
           CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p(privilege)`,
        )
      ).rows,
    );
    expect(privileges.filter((p) => p.can).map((p) => `${p.role} ${p.privilege}`)).toEqual([]);
  });

  it('refuses a member, a viewer, an admin choosing, an actor that is not a person, and a call with no org context, before anything is read', async () => {
    const forbidden = /^42501 PERIOD_LOCK_FORBIDDEN$/;
    expect(await asMember(who.member, (c) => outcome(set(c)))).toMatch(forbidden);
    expect(await asMember(who.viewer, (c) => outcome(set(c)))).toMatch(forbidden);
    expect(await asMember(who.admin, (c) => outcome(set(c)))).toMatch(forbidden);
    expect(await asMember(who.member, (c) => outcome(cancel(c)))).toMatch(forbidden);
    expect(await asMember(who.viewer, (c) => outcome(cancel(c)))).toMatch(forbidden);
    // The system context of the worker is not a person, and a login with no context has no org: refused with 42501 either by the privilege check or by the function's own (PERIOD_LOCK_FORBIDDEN, NO_CONTEXT).
    const refused = /^42501 /;
    expect(await asSystem((c) => outcome(set(c)))).toMatch(refused);
    expect(await asSystem((c) => outcome(cancel(c)))).toMatch(refused);
    expect(await inContext(appUrl, null, (c) => outcome(set(c)))).toMatch(refused);
    expect(await inContext(appUrl, null, (c) => outcome(cancel(c)))).toMatch(refused);
  });

  it('lets an owner choose and an owner or an admin take back, each as far as the next rule: nothing was written by the refusals above', async () => {
    // An admin passes the role check of cancel and meets the next rule: there is nothing to take back.
    expect(await asMember(who.admin, (c) => outcome(cancel(c)))).toBe('P0001 BOOKS_NOT_FOUND');
    // An owner passes the role check of set and writes (rolled back here).
    expect(await asMember(who.owner, (c) => outcome(set(c)))).toBe('ok');
    expect((await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.legal_entity_books WHERE org_id = $1', [orgId])).rowCount)) ?? 0).toBe(0);
  });

  it('keeps ludy_worker from bypassing the tax_profile delete lock via ludy.org_purge while allowing org_purge on an offboarding non-December TT99 org (#5309)', async () => {
    const { orgId: purgeOrgId } = await createOrg(runtime, asUser(who.owner), 'Tổ chức NĐ tháng 3 đóng sổ');
    const dayMs = 86_400_000;
    await admin(async (c) => {
      const entityId = (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [purgeOrgId])).rows[0]?.id as string;
      await c.query(`INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by) VALUES ($1, 3, $2)`, [purgeOrgId, who.owner]);
      await c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2040-04-01')`, [
        purgeOrgId,
        entityId,
      ]);
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', who.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [purgeOrgId, new Date(Date.now() - daysAgo * dayMs), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });

    // Direct worker delete without the purge mark is refused by the fiscal-year guard.
    await inContext(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [purgeOrgId]),
      async (c) => {
        expect(await outcome(c.query(`DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1`, [purgeOrgId]))).toBe('P0001 FISCAL_YEAR_END_LOCKED');
      },
    );

    // Spoofing ludy.org_purge as ludy_worker in an offboarding system context is refused by the SECURITY INVOKER gate.
    await inContext(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [purgeOrgId]),
      async (c) => {
        await c.query(`SELECT pg_catalog.set_config('ludy.org_purge', $1, true)`, [purgeOrgId]);
        expect(await outcome(c.query(`DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1`, [purgeOrgId]))).toBe('42501 ORG_PURGE_FORBIDDEN');
      },
    );

    // Even when CURRENT_USER matches org_purge's owner (a separate SECURITY DEFINER owned by v_purger) in an offboarding
    // ludy_worker system context with ludy.org_purge set, both static SQL and dynamic EXECUTE newline spoofing are refused
    // by the PG_CONTEXT caller-frame check outside ludy_kernel.org_purge(integer).
    await admin(async (c) => {
      const workerRole = dbIds ? dbIds.role('worker') : 'ludy_worker';
      await c.query('BEGIN');
      try {
        const purgerOwner = (
          await c.query<{ owner: string }>(
            `SELECT proowner::regrole::text AS owner FROM pg_catalog.pg_proc WHERE oid = 'ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure`,
          )
        ).rows[0]?.owner as string;
        await c.query(`
          CREATE FUNCTION ludy_kernel.tax_profile_purge_probe(p_org uuid, p_dynamic boolean) RETURNS void
          LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
          BEGIN
            PERFORM pg_catalog.set_config('ludy.org_purge', p_org::text, true);
            IF p_dynamic THEN
              EXECUTE E'DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = $1 /*\\nPL/pgSQL function ludy_kernel.org_purge(integer) line 1 at SQL statement\\n*/' USING p_org;
            ELSE
              DELETE FROM ludy_kernel.tax_profile WHERE org_id = p_org;
            END IF;
          END $$`);
        await c.query(`ALTER FUNCTION ludy_kernel.tax_profile_purge_probe(uuid, boolean) OWNER TO ${purgerOwner}`);
        await c.query(`GRANT EXECUTE ON FUNCTION ludy_kernel.tax_profile_purge_probe(uuid, boolean) TO ${workerRole}`);
        await c.query(`SET LOCAL SESSION AUTHORIZATION ${workerRole}`);
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [purgeOrgId]);
        await c.query('SAVEPOINT before_static_probe');
        expect(await outcome(c.query('SELECT ludy_kernel.tax_profile_purge_probe($1::uuid, false)', [purgeOrgId]))).toBe('42501 ORG_PURGE_FORBIDDEN');
        await c.query('ROLLBACK TO SAVEPOINT before_static_probe');
        await c.query('SAVEPOINT before_dynamic_probe');
        expect(await outcome(c.query('SELECT ludy_kernel.tax_profile_purge_probe($1::uuid, true)', [purgeOrgId]))).toBe('42501 ORG_PURGE_FORBIDDEN');
        await c.query('ROLLBACK TO SAVEPOINT before_dynamic_probe');
      } finally {
        await c.query('ROLLBACK').catch(() => {});
      }
    });

    // Real org_purge deletes ludy_kernel.tax_profile inside its verified ludy.org_purge window cleanly.
    await inContext(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [purgeOrgId]),
      async (c) => {
        const { rows } = await c.query<{ outcome: string }>('SELECT outcome FROM ludy_kernel.org_purge(30)');
        expect(rows).toEqual([{ outcome: 'ok' }]);
        const left = (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.tax_profile WHERE org_id = $1', [purgeOrgId])).rows[0]?.n;
        expect(left).toBe('0');
      },
    );
  });

  it('holds revert_books_regime to the same lock_period owner, search_path, EXECUTE ACL, role gates, and keeps baseline TT133 undeletable (#5310)', async () => {
    const rows = await admin(async (c) =>
      (
        await c.query<{ name: string; definer: boolean; owner: string; config: string[] | null }>(
          `SELECT p.proname AS name, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'ludy_finance' AND p.proname IN ('revert_books_regime', 'unlock_period')
           ORDER BY p.proname, p.pronargs`,
        )
      ).rows,
    );
    const rev = rows.find((r) => r.name === 'revert_books_regime');
    const lockOwner = rows.find((r) => r.name === 'unlock_period')?.owner;
    expect(rev).toBeTruthy();
    expect(rev!.definer).toBe(true);
    expect(rev!.owner).toBe(lockOwner);
    expect(rev!.owner).not.toMatch(/definer_tenant|_app$|_worker$|_tenant$/);
    expect(rev!.config).toEqual(['search_path=pg_catalog, pg_temp']);

    const grantees = await admin(async (c) =>
      (
        await c.query<{ grantee: string; privilege: string }>(
          `SELECT CASE WHEN a.grantee = 0 THEN 'public' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type AS privilege
           FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
           WHERE p.oid = 'ludy_finance.revert_books_regime(uuid,date)'::regprocedure AND a.grantee <> p.proowner
           ORDER BY 1, 2`,
        )
      ).rows,
    );
    expect(grantees.map((g) => [g.grantee, g.privilege])).toEqual([['ludy_tenant', 'EXECUTE']]);

    const forbidden = /^42501 PERIOD_LOCK_FORBIDDEN$/;
    expect(await asMember(who.member, (c) => outcome(revert(c)))).toMatch(forbidden);
    expect(await asMember(who.viewer, (c) => outcome(revert(c)))).toMatch(forbidden);
    expect(await asMember(who.admin, (c) => outcome(revert(c)))).toMatch(forbidden);
    const refused = /^42501 /;
    expect(await asSystem((c) => outcome(revert(c)))).toMatch(refused);
    expect(await inContext(appUrl, null, (c) => outcome(revert(c)))).toMatch(refused);

    // Owner passes the role check and reaches the TT99 prerequisite (writes nothing).
    expect(await asMember(who.owner, (c) => outcome(revert(c)))).toBe('P0001 BOOKS_NOT_TT99');

    // A baseline TT133 row with no preceding row cannot be deleted by cancel_books_regime, while a TT133 switchback row after TT99 can.
    const baseline = await asMember(who.owner, async (c) => {
      // Seed inside a rolled-back transaction via set_books_regime + revert_books_regime for switchback, and test baseline rejection separately.
      await c.query(`SELECT ludy_finance.set_books_regime(NULL, '2040-01-01'::date)`);
      await c.query(`SELECT ludy_finance.revert_books_regime(NULL, '2041-01-01'::date)`);
      expect(await outcome(c.query(`SELECT ludy_finance.cancel_books_regime(NULL, '2041-01-01'::date)`))).toBe('ok');
      return true;
    });
    expect(baseline).toBe(true);
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
                       SELECT org_id, id, 'tt133', '2026.1', '2039-01-01'::date FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [orgId]);
        const appRole = dbIds ? dbIds.role('app') : 'ludy_app';
        await c.query(`SET LOCAL SESSION AUTHORIZATION ${appRole}`);
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(who.owner, orgId)]);
        expect(await outcome(c.query(`SELECT ludy_finance.cancel_books_regime(NULL, '2039-01-01'::date)`))).toBe('P0001 BOOKS_NOT_FOUND');
      } finally {
        await c.query('ROLLBACK').catch(() => {});
      }
    });
  });
});
