// SPDX-License-Identifier: AGPL-3.0-only
// The sealed context of a member-bound MCP grant and its fail-closed catalog, pinned before they exist (ADR-0051 decision 2, ADR-0049; design note on #2975, slice 3, step 3b).
// Every case holds now and keeps holding when the feature lands, so this file passes today and bites the moment the migration does:
// - the catalog `ludy_kernel.mcp_member_table` (once it exists) is read-only data a migration fills: mode 'read' only, no login role can write it, every row names a table that
//   exists, and every policy that reads `ctx_acting_user_id()` is on a table of this catalog or of `member_vy_table` (never in neither); a table opts in to a member grant by a catalog row AND a
//   policy that reads the sealed member (`ctx_mcp_member_id()`), and by nothing else but the two mail tables of #3858 (#7647 step 0 pins both ways, so the first private tool changes no test);
// - the entry `ludy_kernel.enter_mcp_member_context(org, grant)` (once it exists) is executable by the API's login alone, pins its search path, and refuses an org and a grant that
//   are not a live member grant (nothing is entered for a made-up id);
// - until then no policy outside the Vy catalog reads the helper, which is what keeps every private table closed to anything but a user's own context.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import { auditRoleFunctionExecute, auditRoleTablePrivileges, createDbClient, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the sealed context of a member-bound MCP grant and its catalog (#2975, slice 3, step 3b)', () => {
  const dbName = `ludy_test_mcp_member_context_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const asLogin = async (login: string, password: string) => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName(login) : login;
    url.password = password;
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
  }, 120_000);

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const POLICY_TEXT = `coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')`;

  it('reads the helper ctx_acting_user_id() only in policies of a listed table: the Vy catalog, or the MCP catalog once it has rows', async () => {
    await admin(async (c) => {
      const used = (
        await c.query(
          `SELECT DISTINCT format('%I.%I', n.nspname, r.relname) AS t
           FROM pg_policy p JOIN pg_class r ON r.oid = p.polrelid JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE ${POLICY_TEXT} ~* 'ctx_acting_user_id'`,
        )
      ).rows.map((r: { t: string }) => r.t);
      const vy = (await c.query(`SELECT table_name FROM ludy_kernel.member_vy_table`)).rows.map((r: { table_name: string }) => r.table_name);
      const mcpExists = (await c.query(`SELECT to_regclass('ludy_kernel.mcp_member_table') IS NOT NULL AS ok`)).rows[0].ok as boolean;
      const mcp = mcpExists
        ? (await c.query(`SELECT table_name FROM ludy_kernel.mcp_member_table`)).rows.map((r: { table_name: string }) => r.table_name)
        : [];
      expect(used.filter((t: string) => !vy.includes(t) && !mcp.includes(t)), 'a table that reads the helper and is in no catalog').toEqual([]);
    });
  });

  // The sealed member of a member grant is read by `ctx_mcp_member_id()`, directly or through a definer helper named `*_mcp_member_*` (as `conversation_access_mcp_member` is). A table opts in by a
  // policy that reads it AND a row in `mcp_member_table`, never by one of the two alone (step 0 of #7647: this holds with the catalog empty, as now, and with the private tools' rows once they land).
  it('opts a table in to a member grant by both a catalog row and a policy that reads the sealed member, and by nothing else but the two mail tables pinned since #3858', async () => {
    await admin(async (c) => {
      const writes = (
        await c.query(
          `SELECT format('%I.%I.%s', n.nspname, r.relname, p.polname) AS t
           FROM pg_policy p JOIN pg_class r ON r.oid = p.polrelid JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE p.polcmd <> 'r' AND ${POLICY_TEXT} ~* '(ctx_mcp_member_id|[a-z_]+_mcp_member[a-z_]*\\()'`,
        )
      ).rows.map((r: { t: string }) => r.t);
      expect(writes, 'a write policy that reads the sealed member').toEqual([]);
      const readers = (
        await c.query(
          `SELECT DISTINCT format('%I.%I', n.nspname, r.relname) AS t
           FROM pg_policy p JOIN pg_class r ON r.oid = p.polrelid JOIN pg_namespace n ON n.oid = r.relnamespace
           WHERE ${POLICY_TEXT} ~* '(ctx_mcp_member_id|[a-z_]+_mcp_member[a-z_]*\\()'`,
        )
      ).rows.map((r: { t: string }) => r.t);
      const mcpExists = (await c.query(`SELECT to_regclass('ludy_kernel.mcp_member_table') IS NOT NULL AS ok`)).rows[0].ok as boolean;
      const catalog = mcpExists
        ? (await c.query(`SELECT table_name FROM ludy_kernel.mcp_member_table`)).rows.map((r: { table_name: string }) => r.table_name)
        : [];
      // Org tables a member grant reads by the member's own rights, with no catalog row (20270119100000: the conversation and its messages); no other table is let in this way.
      const mail = ['ludy_kernel.conversation', 'ludy_kernel.conversation_message'];
      expect(readers.filter((t: string) => !catalog.includes(t) && !mail.includes(t)), 'a table with a policy that reads the sealed member and no catalog row').toEqual([]);
      expect(catalog.filter((t: string) => !readers.includes(t)), 'a catalog row with no policy that reads the sealed member').toEqual([]);
    });
  });

  it('holds the MCP catalog, once it exists, as read-only data: mode read, a real table, written by no login role', async () => {
    await admin(async (c) => {
      if (!(await c.query(`SELECT to_regclass('ludy_kernel.mcp_member_table') IS NOT NULL AS ok`)).rows[0].ok) return;
      const rows = (await c.query(`SELECT table_name, mode FROM ludy_kernel.mcp_member_table`)).rows as Array<{ table_name: string; mode: string }>;
      for (const r of rows) {
        expect(r.mode, r.table_name).toBe('read');
        expect((await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [r.table_name])).rows[0].ok, r.table_name).toBe(true);
      }
      const privs = await auditRoleTablePrivileges(c, dbIds, 'ludy_kernel.mcp_member_table', ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'], 'brand');
      expect(privs.length).toBeGreaterThan(0);
      for (const { rolname, privilege, ok } of privs) {
        expect(ok, `${rolname} ${privilege} on mcp_member_table`).toBe(false);
      }
    });
  });

  it('gives the entry of the member context, once it exists, to the API login alone, with a pinned search path, and refuses an id that is not a live member grant', async () => {
    const exists = await admin((c) => c.query(`SELECT to_regprocedure('ludy_kernel.enter_mcp_member_context(uuid, uuid)') IS NOT NULL AS ok`).then((r) => r.rows[0].ok as boolean));
    if (!exists) return;
    await admin(async (c) => {
      const { rows: logins, activeAllowed } = await auditRoleFunctionExecute(
        c,
        dbIds,
        'ludy_kernel.enter_mcp_member_context(uuid, uuid)',
        ['crove_app'],
        'brand',
      );
      expect(logins.length).toBeGreaterThan(0);
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} execute enter_mcp_member_context`).toBe(true);
      for (const { rolname, ok, expected } of logins) {
        expect(ok, `${rolname} execute enter_mcp_member_context`).toBe(expected);
      }
      expect((await c.query(`SELECT has_function_privilege('public', 'ludy_kernel.enter_mcp_member_context(uuid, uuid)', 'EXECUTE') AS ok`)).rows[0].ok).toBe(false);
      const cfg = (await c.query(`SELECT proconfig FROM pg_proc WHERE oid = 'ludy_kernel.enter_mcp_member_context(uuid, uuid)'::regprocedure`)).rows[0].proconfig as string[] | null;
      expect(JSON.stringify(cfg)).toContain('search_path=pg_catalog, pg_temp');
    });
    const app = await asLogin('ludy_app', 'test-app-pw');
    try {
      await app.query('BEGIN');
      await expect(app.query(`SELECT ludy_kernel.enter_mcp_member_context($1::uuid, $2::uuid)`, [randomUUID(), randomUUID()])).rejects.toThrow();
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
  });
});
