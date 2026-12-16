// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('finance.voucher.print_payload', () => {
  const dbName = `ludy_test_${Math.random().toString(36).substring(2, 7)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let _runtime: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@test.local`, name: null });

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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 2 });
    db = createDb(pool);
    _runtime = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries]
    });
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const setupOrg = async () => {
    const owner = await person('owner');
    const { orgId } = await createOrg(_runtime, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  };

  it('prints a cash voucher (02-TT)', async () => {
    const { orgId, owner } = await setupOrg();
    const v1 = randomUUID();
    const j1 = randomUUID();
    const e1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      return rows[0]!.id;
    });
    
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, $2, $3, 'cash_payment', '001', '2023-01-01', '1111', 1000)`, [orgId, v1, e1]);
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date) VALUES ($1, $2, $3, 'finance.cash_voucher', $4, '2023-01-01')`, [orgId, j1, e1, v1]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, 1, '331', 1000, 0)`, [orgId, randomUUID(), j1]);
      await c.query(`INSERT INTO ludy_finance.journal_line (org_id, id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, 2, '1111', 0, 1000)`, [orgId, randomUUID(), j1]);
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: v1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.template).toBe('02-TT');
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]!.debitAccount).toBe('331');
    expect(res.lines[0]!.creditAccount).toBe('1111');
    expect(res.draftWatermark).toBe(false);
  });

  it('prints a reversed cash voucher with watermark', async () => {
    const { orgId, owner } = await setupOrg();
    const v1 = randomUUID();
    const j1 = randomUUID();
    const e1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      return rows[0]!.id;
    });
    
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, $2, $3, 'cash_receipt', '002', '2023-01-01', '1111', 1000)`, [orgId, v1, e1]);
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date) VALUES ($1, $2, $3, 'finance.cash_voucher', $4, '2023-01-01')`, [orgId, j1, e1, v1]);
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, reverses_entry_id) VALUES ($1, $2, $3, 'finance.cash_voucher', $4, '2023-01-02', $5)`, [orgId, randomUUID(), e1, v1, j1]);
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: v1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('reversed');
  });

  it('prints a voided purchase document', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();
    const e1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      return rows[0]!.id;
    });
    
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, currency, invoice_date) VALUES ($1, $2, $3, 'purchase', 2000, 'VND', '2023-01-01')`, [orgId, pd1, e1]);
      await c.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, created_at, created_by) VALUES ($1, $2, '2023-01-01', $3)`, [orgId, pd1, owner]);
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('voided');
  });

  it('prints pending cash voucher proposal returns draft', async () => {
    const { orgId, owner } = await setupOrg();
    const p1 = randomUUID();
    const e1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      return rows[0]!.id;
    });
    
    await admin(async (c) => {
      const payload = JSON.stringify({ type: 'cash_payment', date: '2023-01-01', cashAccount: '1111', total: '1000', description: 'test', lines: [{ account: '331', amount: '1000' }] });
      await c.query(`INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, status, payload) VALUES ($1, $2, $3, 'finance.cash_voucher', 'pending', $4)`, [orgId, p1, e1, payload]);
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: p1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
  });

  it('cross org access returns 404', async () => {
    const { orgId, owner } = await setupOrg();
    const { orgId: org2 } = await setupOrg();
    const v1 = randomUUID();
    const e1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      return rows[0]!.id;
    });
    
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, $2, $3, 'cash_payment', '001', '2023-01-01', '1111', 1000)`, [orgId, v1, e1]);
    });

    await expect(_runtime.query('finance.voucher.print_payload', { id: v1 }, { actor: asUser(owner), orgId: org2 })).rejects.toThrow('Không tìm thấy chứng từ');
  });
});
