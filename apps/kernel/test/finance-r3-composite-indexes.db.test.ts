// SPDX-License-Identifier: AGPL-3.0-only
// Verifies the five Accounting Deep Audit Round 3 composite indexes (#8445) are installed,
// valid, ready, and have the expected btree column order and partial predicate.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface IndexRow {
  schema: string;
  table_name: string;
  index_name: string;
  def: string;
  partial: boolean;
  unique: boolean;
  valid: boolean;
  ready: boolean;
}

suite('finance Round 3 composite indexes (#8445)', () => {
  const dbName = `ludy_test_r3_indexes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  }, 120_000);

  afterAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs all five composite and partial indexes with indisvalid = true and expected definitions', async () => {
    const rows = await admin(async (c) => {
      const result = await c.query<IndexRow>(
        `SELECT
           n.nspname AS schema,
           t.relname AS table_name,
           ci.relname AS index_name,
           pg_catalog.pg_get_indexdef(i.indexrelid) AS def,
           i.indpred IS NOT NULL AS partial,
           i.indisunique AS "unique",
           i.indisvalid AS valid,
           i.indisready AS ready
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class ci ON ci.oid = i.indexrelid
         JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = ci.relnamespace
         WHERE (n.nspname = 'ludy_kernel' AND ci.relname IN (
                  'proposal_kind_status_idx',
                  'proposal_command_pending_idx'
                ))
            OR (n.nspname = 'ludy_finance' AND ci.relname IN (
                  'einvoice_draft_entity_date_id_idx',
                  'purchase_document_entity_date_created_id_idx',
                  'journal_entry_entity_date_created_id_idx'
                ))
         ORDER BY n.nspname, ci.relname`,
      );
      return result.rows;
    });

    const byName = new Map(rows.map((r) => [`${r.schema}.${r.index_name}`, r]));
    expect(rows).toHaveLength(5);

    const proposalKindStatus = byName.get('ludy_kernel.proposal_kind_status_idx');
    expect(proposalKindStatus).toBeDefined();
    expect(proposalKindStatus?.table_name).toBe('proposal');
    expect(proposalKindStatus?.valid).toBe(true);
    expect(proposalKindStatus?.ready).toBe(true);
    expect(proposalKindStatus?.unique).toBe(false);
    expect(proposalKindStatus?.partial).toBe(false);
    expect(proposalKindStatus?.def).toContain('USING btree (org_id, kind, status)');

    const proposalCommandPending = byName.get('ludy_kernel.proposal_command_pending_idx');
    expect(proposalCommandPending).toBeDefined();
    expect(proposalCommandPending?.table_name).toBe('proposal');
    expect(proposalCommandPending?.valid).toBe(true);
    expect(proposalCommandPending?.ready).toBe(true);
    expect(proposalCommandPending?.unique).toBe(false);
    expect(proposalCommandPending?.partial).toBe(true);
    expect(proposalCommandPending?.def).toContain('USING btree (org_id, command, status)');
    expect(proposalCommandPending?.def).toMatch(/WHERE .*status = 'pending'/);

    const einvoiceDraft = byName.get('ludy_finance.einvoice_draft_entity_date_id_idx');
    expect(einvoiceDraft).toBeDefined();
    expect(einvoiceDraft?.table_name).toBe('einvoice_draft');
    expect(einvoiceDraft?.valid).toBe(true);
    expect(einvoiceDraft?.ready).toBe(true);
    expect(einvoiceDraft?.unique).toBe(false);
    expect(einvoiceDraft?.partial).toBe(false);
    expect(einvoiceDraft?.def).toContain('USING btree (org_id, legal_entity_id, invoice_date DESC, id DESC)');

    const purchaseDoc = byName.get('ludy_finance.purchase_document_entity_date_created_id_idx');
    expect(purchaseDoc).toBeDefined();
    expect(purchaseDoc?.table_name).toBe('purchase_document');
    expect(purchaseDoc?.valid).toBe(true);
    expect(purchaseDoc?.ready).toBe(true);
    expect(purchaseDoc?.unique).toBe(false);
    expect(purchaseDoc?.partial).toBe(false);
    expect(purchaseDoc?.def).toContain(
      'USING btree (org_id, legal_entity_id, invoice_date DESC, created_at DESC, id DESC)',
    );

    const journalEntry = byName.get('ludy_finance.journal_entry_entity_date_created_id_idx');
    expect(journalEntry).toBeDefined();
    expect(journalEntry?.table_name).toBe('journal_entry');
    expect(journalEntry?.valid).toBe(true);
    expect(journalEntry?.ready).toBe(true);
    expect(journalEntry?.unique).toBe(false);
    expect(journalEntry?.partial).toBe(false);
    expect(journalEntry?.def).toContain(
      'USING btree (org_id, legal_entity_id, entry_date DESC, created_at DESC, id DESC)',
    );
  });
});
