// SPDX-License-Identifier: AGPL-3.0-only
// What a member-bound MCP grant may read of a member's own private work, pinned before the first private tool exists (#7647 step 0; owner decision 2026-12-09; ADR-0049, ADR-0051 decision 2).
// The private tools (`ludy_my_tasks`, `ludy_my_meetings`, `ludy_my_notes`) land in step 1 as rows of `ludy_kernel.mcp_member_table` and the read policies that go with them. Every case here holds now
// (the catalog is empty, so a member context reads nothing private) and keeps holding when those rows land, so step 1 changes no test of the suite:
// - a note or a meeting another member holds in private is never read by a member context, in any table of the catalog or out of it, and a member context never reads a row its own person does not;
// - a table the catalog does not list is closed to a member context (the private notes and meetings are today);
// - a catalog row names an org TABLE with row security and a policy of its own (never a view: a view has no policy, and one that read the sealed member would fail the Vy background net), and never a
//   relation that holds a note body or a transcript: a note's text reaches no tool, only the member's confirmation puts it anywhere (the V9 rule). Notes therefore enter the catalog as a metadata
//   table of their own (title, notebook, dates, tags; no body), kept by the note's own commands, never as `ludy_notes.note`;
// - another org's rows, and a sealed member who is not a member of the org, read nothing.
// The tables are found in the catalog at run time, never listed here, so a row added in step 1 is held to every case without a change to this file.
// The sealed contexts are written by the superuser (ctx_write) in the exact shape the entries write, then read as ludy_tenant; no entry or tool of the feature is needed.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// The private tables that exist today: a member context reads none of them unless the catalog lists it.
const PRIVATE_TABLES = ['ludy_notes.note', 'ludy_meetings.meeting'];
// A word in each member's private rows: it names the owner, so a leak names whose row was read.
const tag = (who: string) => `[7647:${who}]`;
const privateWord = (table: string) => (table === 'ludy_notes.note' ? 'private note' : 'attendees meeting');

suite("what a member-bound MCP grant reads of a member's own private work (#7647 step 0, invariants first)", () => {
  const dbName = `ludy_test_mcp_member_private_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  const roleOf = (who: string) => (who === 'carol' ? 'viewer' : who === 'owner' ? 'owner' : 'member');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  // The context the member entry seals and the one a person's own session has, written by the superuser, then the session reads as ludy_tenant.
  type Sealed = Record<string, unknown>;
  const memberCtx = (org: string, who: string, role = 'member'): Sealed => ({
    v: 1, org, actor: 'agent', user: null, role, agent: randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_member', member: who,
  });
  const personCtx = (org: string, who: string, role = 'member'): Sealed => ({ v: 1, org, actor: 'user', user: who, role, le_scope: ['*'], flags: [] });
  async function asSealed<T>(ctx: Sealed, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }
  // Every row of one table the context reads, as the JSON text of the row. A table the login cannot read answers nothing.
  async function rowsOf(ctx: Sealed, table: string): Promise<string[]> {
    return asSealed(ctx, async (c) => {
      try {
        return (await c.query<{ j: string }>(`SELECT pg_catalog.row_to_json(t)::text AS j FROM ${table} t`)).rows.map((r) => r.j);
      } catch (error) {
        if ((error as { code?: string }).code === '42501') return [];
        throw error;
      }
    });
  }
  const catalog = async () => (await sqlAdmin<{ table_name: string }>(`SELECT table_name FROM ludy_kernel.mcp_member_table ORDER BY 1`)).rows.map((r) => r.table_name);

  async function seedNote(org: string, owner: string, visibility: 'private' | 'org') {
    await sqlAdmin(`INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body) VALUES ($1, $2, $3, $4, $5, $6)`, [
      org, randomUUID(), users[owner], visibility, `${tag(owner)} ${visibility} note`, `${tag(owner)} text of a ${visibility} note`,
    ]);
  }
  async function seedMeeting(org: string, recorder: string, visibility: 'org' | 'attendees') {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $5, 'vi', now(), now() + interval '30 minutes', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, randomUUID(), users[recorder], visibility, `${tag(recorder)} ${visibility === 'org' ? 'org' : 'attendees'} meeting`],
    );
  }

  async function seedTask(org: string, owner: string) {
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, created_by_id) VALUES ($1, $2, $3, 'human', 'user', $4)`, [org, randomUUID(), `${tag(owner)} task`, users[owner]]);
  }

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
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] });
    for (const key of ['owner', 'alice', 'bob', 'carol', 'foreign']) users[key] = await upsertIdentity(db, { issuer: 'mcp-member-private', subject: key, email: `${key}@mcp-member-private.test`, name: key });
    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgA, users.alice, users.bob, users.carol]);
    // Each member holds a private note and a meeting of attendees only, and an org-visible note and meeting; the owner too, whose own grant must not read the members' private ones either.
    for (const who of ['alice', 'bob', 'owner']) {
      await seedNote(orgA, who, 'private');
      await seedNote(orgA, who, 'org');
      await seedMeeting(orgA, who, 'attendees');
      await seedMeeting(orgA, who, 'org');
      await seedTask(orgA, who);
    }
    // Another org holds the same kinds of rows, which no member of org A may read.
    await seedNote(orgB, 'foreign', 'private');
    await seedNote(orgB, 'foreign', 'org');
    await seedMeeting(orgB, 'foreign', 'attendees');
    await seedMeeting(orgB, 'foreign', 'org');
    await seedTask(orgB, 'foreign');
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it("has private rows in the tables to guard, and a person reads their own private rows and not another member's (the fixtures are not vacuous)", async () => {
    for (const table of PRIVATE_TABLES) {
      for (const who of ['alice', 'bob']) {
        const other = who === 'alice' ? 'bob' : 'alice';
        const rows = (await rowsOf(personCtx(orgA, users[who] as string), table)).join('\n');
        expect(rows, `${who} reads their own private row of ${table}`).toContain(`${tag(who)} ${privateWord(table)}`);
        expect(rows, `${who} reads no private row of ${other} in ${table}`).not.toContain(`${tag(other)} ${privateWord(table)}`);
      }
    }
  });

  it("closes the private notes and meetings to a member context unless the catalog lists their table, and never reads another member's private row from a listed one", async () => {
    const listed = await catalog();
    for (const table of PRIVATE_TABLES) {
      for (const who of ['alice', 'bob', 'carol', 'owner']) {
        const rows = await rowsOf(memberCtx(orgA, users[who] as string, roleOf(who)), table);
        if (!listed.includes(table)) {
          expect(rows, `${who} reads a row of ${table}, which the catalog does not list`).toEqual([]);
          continue;
        }
        const text = rows.join('\n');
        for (const other of ['alice', 'bob', 'owner'].filter((o) => o !== who)) {
          expect(text, `${who}'s grant reads ${other}'s row of ${table}`).not.toContain(tag(other));
        }
      }
    }
  });

  it("reads, in every table the catalog lists (whatever it is), no row its own person does not read, no row of another org, and no row of another member at all (shared or private: only their own)", async () => {
    for (const table of await catalog()) {
      for (const who of ['alice', 'bob', 'carol', 'owner']) {
        const own = new Set(await rowsOf(personCtx(orgA, users[who] as string, roleOf(who)), table));
        const rows = await rowsOf(memberCtx(orgA, users[who] as string, roleOf(who)), table);
        for (const row of rows) expect(own.has(row), `${who}'s grant reads a row of ${table} that ${who} does not: ${row.slice(0, 120)}`).toBe(true);
        const text = rows.join('\n');
        for (const other of ['alice', 'bob', 'owner'].filter((o) => o !== who)) {
          expect(text, `${who}'s grant reads a row of ${other} in ${table}, a member reads only their own`).not.toContain(tag(other));
        }
        expect(text, `${who}'s grant reads a row of another org in ${table}`).not.toContain(tag('foreign'));
      }
    }
  });

  it('reads nothing for a sealed member who is not a member of the org, in the private tables and in every listed one', async () => {
    const stranger = randomUUID();
    const listed = await catalog();
    for (const table of new Set([...PRIVATE_TABLES, ...listed])) {
      const own = new Set(await rowsOf(personCtx(orgA, stranger), table));
      const rows = await rowsOf(memberCtx(orgA, stranger), table);
      for (const row of rows) expect(own.has(row), `a stranger's grant reads a row of ${table}: ${row.slice(0, 120)}`).toBe(true);
      if (!listed.includes(table)) expect(rows, table).toEqual([]);
    }
  });

  it('lists only org tables with row security (never a view) and no relation that holds a note body or a transcript', async () => {
    for (const table of await catalog()) {
      const [schema, name] = table.split('.') as [string, string];
      const rel = (
        await sqlAdmin<{ kind: string; rls: boolean; cols: string[] }>(
          `SELECT c.relkind::text AS kind, c.relrowsecurity AS rls,
                  ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, name],
        )
      ).rows[0];
      expect(rel, `${table} exists`).toBeDefined();
      expect(rel?.cols, `${table} is an org table`).toContain('org_id');
      expect(['r', 'p'], `${table} is a table (a view has no policy of its own)`).toContain(rel?.kind);
      expect(rel?.rls, `${table} has row security`).toBe(true);
      expect(rel?.cols, `${table} holds a note body`).not.toContain('body');
      expect(name, `${table} holds a transcript`).not.toMatch(/transcript/);
      expect(rel?.cols, `${table} holds a transcript`).not.toContain('transcript');
    }
  });
});
