// SPDX-License-Identifier: AGPL-3.0-only
// The candidate set of the VAT report's sales invoices (#5314, follow-up of #613), on PostgreSQL 17: the period date of a sales invoice is its draft's sale date or else its own invoice date, and that test
// sits after the join to the e-invoice draft, so no index could prune an entity's older history. The report (modules/finance/src/vat.ts, `saleCandidates`) now reads the documents dated on or after the
// period's first day through purchase_document_direction_date_idx, plus the older documents whose draft has a sale date inside the period, and applies the same period test to them. This file shows by
// EXPLAIN that the first branch takes the invoice date as an index condition and that the old form could not; the figures, including a document dated before the period whose draft was sold inside it,
// are in finance-einvoice-late-sale.db.test.ts. Both queries are written here as plain SQL, as the planner sees them.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the pre-filter of the VAT report sales invoices', () => {
  const dbName = `ludy_test_vat_sales_prefilter_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const ORG = "'00000000-0000-7000-8000-000000000001'";
  const ENTITY = "'00000000-0000-7000-8000-000000000002'";
  // The first branch of the candidate set: the sales documents of the entity dated on or after the period's first day.
  const candidateQuery = `EXPLAIN SELECT a.id FROM ludy_finance.purchase_document AS a
    WHERE a.org_id = ${ORG} AND a.legal_entity_id = ${ENTITY} AND a.direction = 'sale' AND a.invoice_date >= DATE '2026-03-01'`;
  // The form that was there before: the period test on the join's column, with nothing an index could take.
  const oldQuery = `EXPLAIN SELECT d.id FROM ludy_finance.purchase_document d
    LEFT JOIN LATERAL (
      SELECT e.sale_date FROM ludy_finance.einvoice_draft e
      WHERE e.org_id = d.org_id AND e.legal_entity_id = d.legal_entity_id AND e.state = 'issued'
      ORDER BY e.issued_at, e.id LIMIT 1
    ) sd ON true
    WHERE d.org_id = ${ORG} AND d.legal_entity_id = ${ENTITY} AND d.direction = 'sale'
      AND COALESCE(sd.sale_date, d.invoice_date) >= DATE '2026-03-01' AND COALESCE(sd.sale_date, d.invoice_date) <= DATE '2026-03-31'`;

  const planOf = (sql: string) =>
    admin(async (c) => {
      // The tables are empty here, so the sequential scan is switched off: the question is which conditions an index can take, not what a tiny table costs.
      await c.query('SET enable_seqscan = off');
      const { rows } = await c.query<{ 'QUERY PLAN': string }>(sql);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
  }, 120_000);

  afterAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reads the documents dated from the period on as an index range on the invoice date', async () => {
    // The tables are empty, so the planner has no statistics to prefer an index on the invoice date over the one on the legal entity: the others are dropped (this database is the test's own), and
    // what is asked is whether the invoice date can be the condition of an index scan at all.
    await admin(async (c) => {
      await c.query(`DO $$ DECLARE r record; BEGIN
        FOR r IN SELECT i.indexname FROM pg_catalog.pg_indexes i WHERE i.schemaname = 'ludy_finance' AND i.tablename = 'purchase_document'
                   AND i.indexname NOT IN ('purchase_document_date_idx', 'purchase_document_direction_date_idx')
                   AND i.indexname NOT IN (SELECT k.conname FROM pg_catalog.pg_constraint k WHERE k.conrelid = 'ludy_finance.purchase_document'::pg_catalog.regclass)
        LOOP EXECUTE pg_catalog.format('DROP INDEX ludy_finance.%I', r.indexname); END LOOP; END $$`);
    });
    const plan = await planOf(candidateQuery);
    // An index on the invoice date takes the bound as a condition of the scan, whichever of the two the planner prefers on tables this empty: (org, direction, invoice date) or (org, invoice date).
    expect(plan).toMatch(/purchase_document_(direction_)?date_idx/);
    expect(plan).toMatch(/Index Cond:[^\n]*invoice_date >= /);
  });

  it('could not take any condition on the invoice date before, only the period test written on the join', async () => {
    expect(await planOf(oldQuery)).not.toMatch(/Index Cond:[^\n]*invoice_date >= /);
  });
});
