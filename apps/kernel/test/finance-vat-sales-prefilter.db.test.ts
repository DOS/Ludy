// SPDX-License-Identifier: AGPL-3.0-only
// The pre-filter of the VAT report's sales invoices (#5314, follow-up of #613), on PostgreSQL 17: the sale date of an invoice is never after its invoice date (einvoice_draft_sale_date_check), so the
// report of a period reads only the invoices dated on or after the period's first day, and the planner can then range-scan purchase_document_direction_date_idx instead of reading an entity's whole
// history of sales invoices (the test of the period date, COALESCE(sale_date, invoice_date), sits after the join to the e-invoice draft and cannot use an index). The query is the one `loadVatReport`
// (modules/finance/src/vat.ts) builds for `saleDocs`, written here as plain SQL with its own conditions; the report's figures are covered by finance-vat.db.test.ts.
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

  // The sales invoices of one entity in a period, with the sale date of the e-invoice draft it was issued from (a left join lateral, as in loadVatReport).
  const salesQuery = (prefilter: boolean) => `EXPLAIN SELECT d.id FROM ludy_finance.purchase_document d
    LEFT JOIN LATERAL (
      SELECT e.sale_date FROM ludy_finance.einvoice_draft e
      WHERE e.org_id = d.org_id AND e.legal_entity_id = d.legal_entity_id AND e.state = 'issued'
      ORDER BY e.issued_at, e.id LIMIT 1
    ) sd ON true
    WHERE d.org_id = '00000000-0000-7000-8000-000000000001' AND d.legal_entity_id = '00000000-0000-7000-8000-000000000002' AND d.direction = 'sale'
      ${prefilter ? "AND d.invoice_date >= DATE '2026-03-01'" : ''}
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

  it('keeps the sale date from ever being after the invoice date, which is what makes the lower bound safe', async () => {
    const def = await admin(async (c) =>
      (
        await c.query<{ def: string }>(
          `SELECT pg_catalog.pg_get_constraintdef(k.oid) AS def FROM pg_catalog.pg_constraint k WHERE k.conname = 'einvoice_draft_sale_date_check' AND k.conrelid = 'ludy_finance.einvoice_draft'::pg_catalog.regclass`,
        )
      ).rows[0]?.def,
    );
    expect(def).toMatch(/sale_date IS NULL\)? OR \(?sale_date <= invoice_date/);
  });

  it('range-scans an index on the invoice date with the pre-filter, and cannot without it', async () => {
    const withBound = await planOf(salesQuery(true));
    // An index on the invoice date takes the bound as a condition of the scan, whichever of the two the planner prefers on tables this empty: (org, direction, invoice date) or (org, invoice date).
    expect(withBound).toMatch(/purchase_document_(direction_)?date_idx/);
    expect(withBound).toMatch(/Index Cond:[^\n]*invoice_date >= /);
    // Without it the only condition on the date is the period test written on the join's column, which no index can take.
    const withoutBound = await planOf(salesQuery(false));
    expect(withoutBound).not.toMatch(/Index Cond:[^\n]*invoice_date >= /);
  });
});
