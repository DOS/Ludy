// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for finance.invoice.adjustment_match (Wave 68d, Refs #8068):
// - Strictly read-only: NEVER auto-posts or inserts journal entries.
// - Matches original posted document in (org_id, legal_entity_id) with leading-zero and series normalization.
// - Distinguishes matched, ambiguous, and not_found outcomes cleanly (bounded to 5 candidates).
// - Enforces strict tenant (org_id) and legal_entity_id isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic checksum-invalid tax codes (see tools/ci/pii-scan.mjs).
const SELLER_TAX_A = '0101234564';
const SELLER_TAX_B = '0309876546';

interface MatchResult {
  matchStatus: 'matched' | 'ambiguous' | 'not_found';
  candidates: Array<{
    documentId: string;
    direction: 'purchase' | 'sale';
    invoiceSeries: string;
    invoiceNumber: string;
    invoiceDate: string;
    counterpartyName: string;
    totalAmount: string;
    status: 'posted' | 'voided';
  }>;
  recommendedActionVi: string;
}

suite('finance.invoice.adjustment_match (Wave 68d, Refs #8068)', () => {
  const dbName = `ludy_test_invoice_adj_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgA = '';
  let ownerA = '';
  let entityA1 = '';
  let entityA2 = '';
  let orgB = '';
  let ownerB = '';
  let docA1 = '';
  let docA1Dup1 = '';
  let docA1Dup2 = '';
  let docA2 = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@invoice-adj.test`,
      name: null,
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    ownerA = await person('owner-a');
    orgA = (await createOrg(rt, asUser(ownerA), `Org A ${randomUUID().slice(0, 6)}`)).orgId;

    ownerB = await person('owner-b');
    orgB = (await createOrg(rt, asUser(ownerB), `Org B ${randomUUID().slice(0, 6)}`)).orgId;

    const entityRows = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [
        orgA,
      ]),
    );
    entityA1 = entityRows.rows[0]?.id ?? '';
    expect(entityA1).toBeTruthy();

    entityA2 = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.legal_entity (id, org_id, name, kind, created_by) VALUES ($1, $2, 'Chi nhanh 2', 'branch', $3)`,
        [entityA2, orgA, ownerA],
      ),
    );

    const partyA = randomUUID();
    const partyB = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code) VALUES ($1, $2, 'organization', 'Cong ty NCC Alpha', $3)`,
        [orgA, partyA, SELLER_TAX_A],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code) VALUES ($1, $2, 'organization', 'Cong ty NCC Beta', $3)`,
        [orgA, partyB, SELLER_TAX_B],
      );

      // Unique posted document in entityA1 (series C25TAA, number 0000123).
      docA1 = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, 'purchase', 'C25TAA', '0000123', '2025-10-10', 'VND', '1000000', '100000', '1100000')`,
        [orgA, docA1, entityA1, partyA],
      );

      // Two documents in entityA1 sharing invoice_number 0000555 across different series (ambiguous unless series given).
      docA1Dup1 = randomUUID();
      docA1Dup2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES
          ($1, $2, $3, $4, 'purchase', '1C25TAA', '0000555', '2025-10-11', 'VND', '500000', '50000', '550000'),
          ($1, $5, $3, $6, 'purchase', '1C25TBB', '0000555', '2025-10-12', 'VND', '700000', '70000', '770000')`,
        [orgA, docA1Dup1, entityA1, partyA, docA1Dup2, partyB],
      );

      // Document strictly in entityA2 (must not leak into entityA1 queries).
      docA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, 'purchase', '1C25TCC', '0000888', '2025-10-15', 'VND', '2000000', '200000', '2200000')`,
        [orgA, docA2, entityA2, partyA],
      );
    });
  }, 60_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('matches original posted document by normalized number, template-prefixed series, and sellerTaxCode without creating journal entries', async () => {
    const res = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA1,
        relatedSeries: '1C25TAA',
        relatedNumber: '123',
        sellerTaxCode: SELLER_TAX_A,
        adjustmentKind: 'return_decrease',
        netSubtotal: '-500000',
        netVat: '-50000',
        netTotal: '-550000',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(res.matchStatus).toBe('matched');
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]).toMatchObject({
      documentId: docA1,
      direction: 'purchase',
      invoiceSeries: 'C25TAA',
      invoiceNumber: '0000123',
      counterpartyName: 'Cong ty NCC Alpha',
      status: 'posted',
    });
    expect(res.recommendedActionVi).toContain('trả lại hàng mua');

    // Critical safety invariant: zero journal entries created by this read-only query.
    const entries = await admin((c) =>
      c.query<{ count: string }>('SELECT count(*)::text AS count FROM ludy_finance.journal_entry WHERE org_id = $1', [
        orgA,
      ]),
    );
    expect(entries.rows[0]?.count).toBe('0');
  });

  it('returns ambiguous when multiple documents share the invoice number and narrows to matched with series', async () => {
    const ambiguous = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA1,
        relatedNumber: '555',
        adjustmentKind: 'trade_discount',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ambiguous.matchStatus).toBe('ambiguous');
    expect(ambiguous.candidates.map((c) => c.documentId).sort()).toEqual([docA1Dup1, docA1Dup2].sort());

    const narrowed = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA1,
        relatedSeries: '1C25TBB',
        relatedNumber: '0000555',
        adjustmentKind: 'trade_discount',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(narrowed.matchStatus).toBe('matched');
    expect(narrowed.candidates).toHaveLength(1);
    expect(narrowed.candidates[0]?.documentId).toBe(docA1Dup2);
  });

  it('returns not_found for unknown invoice numbers', async () => {
    const res = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA1,
        relatedNumber: '9999999',
        adjustmentKind: 'adjustment_decrease',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(res.matchStatus).toBe('not_found');
    expect(res.candidates).toHaveLength(0);
    expect(res.recommendedActionVi).toContain('Chưa tìm thấy hóa đơn gốc');
  });

  it('enforces strict legal_entity_id and org_id tenant isolation', async () => {
    // Entity A1 cannot see docA2 (belongs to entityA2).
    const wrongEntity = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA1,
        relatedNumber: '0000888',
        adjustmentKind: 'replacement',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(wrongEntity.matchStatus).toBe('not_found');

    // Entity A2 sees docA2.
    const rightEntity = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        legalEntityId: entityA2,
        relatedNumber: '888',
        adjustmentKind: 'replacement',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(rightEntity.matchStatus).toBe('matched');
    expect(rightEntity.candidates[0]?.documentId).toBe(docA2);

    // Org B cannot see org A's documents.
    const crossOrg = await rt.query<MatchResult>(
      'finance.invoice.adjustment_match',
      {
        relatedNumber: '0000123',
        adjustmentKind: 'adjustment_decrease',
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(crossOrg.matchStatus).toBe('not_found');
    expect(crossOrg.candidates).toHaveLength(0);
  });
});
