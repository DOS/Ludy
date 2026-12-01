// SPDX-License-Identifier: AGPL-3.0-only
// No trigger function writes a sales e-invoice draft (#2561 item 7, ADR-0044). The draft guard (ludy_finance.einvoice_draft_guard) tells the foreign keys' own action, which may
// empty `created_by`, `buyer_party_id` and the two file links of a draft, from a statement a person or the job writes by the trigger depth: `pg_trigger_depth() > 1` is the
// foreign key's. A trigger function a future migration adds (tenants cannot create triggers) that updates the draft would also run at depth 2 and open that stand-in again, so
// none may.
//
// What this test checks, and what it does not: it reads the BODIES of the trigger functions (every non-internal trigger, on any table) and looks for a write to the draft table
// (UPDATE, INSERT INTO, DELETE FROM or MERGE INTO, with or without ONLY and with or without the schema and quotes). The limits, all of them:
//   - it does NOT follow the functions a trigger function calls, so a trigger function that calls a helper that writes the draft is not seen here;
//   - it does not see dynamic SQL (EXECUTE of a string built at run time);
//   - it does not see a write through a view or under another name (an alias, a table the draft is inherited into, a rule);
//   - it is a textual check: a comment or extra whitespace between the words, or around the dot of a qualified name, can hide a write, and a function that only mentions such
//     a statement in a comment is named (that fails closed).
// The internal triggers of the foreign keys are left out on purpose: they are the stand-in's own subject. The single allowed exception is the guard itself
// (ludy_finance.einvoice_draft_guard), which returns the row and writes nothing; it is named here so a comment in it can never fail the check.
// A control makes sure the check is not empty: a trigger function that does update the draft is made inside a rolled back transaction and must be found.
// Keep this directory self-contained: import code under test, not fixtures from outside it. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run
// creates and drops its own database.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A write to the draft table in a function body: the statement word, then the table with or without its schema and quotes, and not a longer name (einvoice_draft_line).
const WRITES_DRAFT = '(update|insert[[:space:]]+into|delete[[:space:]]+from|merge[[:space:]]+into)[[:space:]]+(only[[:space:]]+)?("?ludy_finance"?[.])?"?einvoice_draft"?([^_a-z0-9]|$)';
const OFFENDERS = `
  SELECT n.nspname || '.' || p.proname AS fn, t.tgrelid::pg_catalog.regclass::text AS on_table
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE NOT t.tgisinternal
     AND p.prosrc ~* '${WRITES_DRAFT}'
     AND NOT (n.nspname = 'ludy_finance' AND p.proname = 'einvoice_draft_guard')
   ORDER BY 1, 2`;

suite('no trigger function writes an e-invoice draft (#2561 item 7)', () => {
  const dbName = `ludy_test_einvoice_trigger_writer_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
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
  });

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('finds none among the trigger functions of the migrated database', async () => {
    expect(await admin(async (c) => (await c.query(OFFENDERS)).rows)).toEqual([]);
  });

  it('would find one: the check sees a trigger function that updates the draft table, with the schema or without it, and not one that only reads it', async () => {
    const found = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('CREATE TABLE public.invariant_scratch (id int)');
        const make = async (name: string, body: string) => {
          await c.query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$ BEGIN ${body} RETURN NEW; END $f$`);
          await c.query(`CREATE TRIGGER ${name} BEFORE INSERT ON public.invariant_scratch FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
        };
        await make('invariant_qualified', 'UPDATE ludy_finance.einvoice_draft SET created_by = NULL;');
        await make('invariant_bare', 'DELETE   FROM einvoice_draft;');
        await make('invariant_insert', 'INSERT INTO "ludy_finance"."einvoice_draft" (org_id) VALUES (NEW.id::text::uuid);');
        await make('invariant_only_update', 'UPDATE ONLY ludy_finance.einvoice_draft SET created_by = NULL;');
        await make('invariant_only_delete', 'DELETE FROM ONLY einvoice_draft;');
        await make('invariant_reads_only', 'PERFORM 1 FROM ludy_finance.einvoice_draft; PERFORM 1 FROM ludy_finance.einvoice_draft_line;');
        return (await c.query<{ fn: string }>(OFFENDERS)).rows.map((r) => r.fn);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(found).toEqual(['public.invariant_bare', 'public.invariant_insert', 'public.invariant_only_delete', 'public.invariant_only_update', 'public.invariant_qualified']);
    // And the rolled back control left nothing behind.
    expect(await admin(async (c) => (await c.query(OFFENDERS)).rows)).toEqual([]);
  });
});
