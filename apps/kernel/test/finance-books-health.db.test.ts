// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import type { FinanceBooksHealthResult } from '@ludy/kernel-contract';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.books_health.summary', () => {
  const dbName = `ludy_test_health_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@health.test`, name: null });

  const portalList = async (period: string, direction: 'purchase' | 'sale', numbers: string[]) => {
    const root = new pg.Client({ connectionString: adminUrl });
    await root.connect();
    try {
      const fileId = randomUUID();
      const sha = randomUUID().replaceAll('-', '').repeat(2);
      await root.query(`INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'ds.xlsx', 'application/octet-stream', 10, 'upload')`, [o.orgId, fileId, sha, `org/${o.orgId}/${sha}`]);
      const entityRow = (await root.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`, [o.orgId])).rows[0];
      if (!entityRow) throw new Error('No legal entity found');
      const defaultEntity = entityRow.id;
      const listRow = (await root.query<{ id: string }>(`INSERT INTO ludy_finance.portal_invoice_list (org_id, period, file_id, filename, direction, legal_entity_id) VALUES ($1, $2, $3, 'ds.xlsx', $4, $5) RETURNING id`, [o.orgId, period, fileId, direction, defaultEntity])).rows[0];
      if (!listRow) throw new Error('Failed to insert list');
      const id = String(listRow.id);
      const quarter = /^(\d{4})-Q(\d)$/.exec(period);
      const issued = quarter ? `${quarter[1]}-${String((Number(quarter[2]) - 1) * 3 + 1).padStart(2, '0')}-10` : `${period}-10`;
      for (const [i, number] of numbers.entries()) {
        await root.query(`INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, seller_name, buyer_tax_code, template, series, number, issue_date, subtotal, vat_amount, total, status) VALUES ($1, $2, $3, '0101234564', 'Bên bán', $4, '1', 'C26TAA', $5, $6, 1000000, 100000, 1100000, 'original')`, [o.orgId, id, i + 1, direction === 'sale' ? '0301234567' : null, number, issued]);
      }
      await root.query(`UPDATE ludy_finance.portal_invoice_list SET status = 'done', row_count = $2 WHERE id = $1`, [id, numbers.length]);
    } finally {
      await root.end();
    }
  };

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner };
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns healthy summary for new org', async () => {
    const result = (await rt.query('finance.books_health.summary', {
      month: '2026-10',
    }, { orgId: o.orgId, actor: asUser(o.owner) })) as FinanceBooksHealthResult;

    expect(result.score).toBe(80);
    expect(result.band).toBe('attention');
    expect(result.priorityHint.topKey).toBe('month_close_readiness');
    expect(result.month).toBe('2026-10');
    expect(result.purchasePeriod).toBeNull();
  });

  it('reads quarterly portal list for missing purchase invoices', async () => {
    // 1. Update org VAT filing period to 'quarter'
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'quarter' }, {
      actor: asUser(o.owner),
      orgId: o.orgId,
      idempotencyKey: randomUUID(),
    });

    // 2. Add a list for 2026-Q4 with 2 missing purchase invoices
    await portalList('2026-Q4', 'purchase', ['Q1', 'Q2']);

    // 3. Query books_health.summary for 2026-12 (the last month of Q4)
    const result12 = (await rt.query('finance.books_health.summary', {
      month: '2026-12',
    }, { orgId: o.orgId, actor: asUser(o.owner) })) as FinanceBooksHealthResult;

    const missingItems = result12.items.find(i => i.key === 'missing_purchase_invoices');
    expect(missingItems?.count).toBe(2);
    expect(result12.purchasePeriod).toBe('2026-Q4');

    // 4. Query for 2026-11 (middle month of Q4)
    const result11 = (await rt.query('finance.books_health.summary', {
      month: '2026-11',
    }, { orgId: o.orgId, actor: asUser(o.owner) })) as FinanceBooksHealthResult;
    
    // For 2026-11, portalPeriods is ['2026-11']. It shouldn't read the Q4 list.
    const missingItems11 = result11.items.find(i => i.key === 'missing_purchase_invoices');
    expect(missingItems11?.count).toBe(0);
    expect(result11.purchasePeriod).toBeNull();
  });
});
