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
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('finance.voucher.print_payload', () => {
  const dbName = `ludy_test_${Math.random().toString(36).substring(2, 7)}`;
  let pool: pg.Pool;
  let db: Db;
  let _runtime: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@test.local`, name: null });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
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

  it('verifies the query is registered', async () => {
    expect(_runtime.getQuery('finance.voucher.print_payload')).toBeDefined();
  });

  it('prints a cash voucher (02-TT)', async () => {
    const { orgId, owner } = await setupOrg();
    await pool.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, 'e1', 'E1', true) ON CONFLICT (org_id, id) DO NOTHING`, [orgId]);
    const ctx = { orgId, userId: owner, memberRole: 'owner' as const };
    
    // Prepare test data
    await pool.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, 'v1', 'e1', 'cash_payment', '001', '2023-01-01', '1111', 1000)`, [orgId]);
    await pool.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date) VALUES ($1, 'j1', 'e1', 'finance.cash_voucher', 'v1', '2023-01-01')`, [orgId]);
    await pool.query(`INSERT INTO ludy_finance.journal_line (org_id, id, entry_id, line_no, account_code, debit, credit) VALUES ($1, 'jl1', 'j1', 1, '331', 1000, 0)`, [orgId]);
    await pool.query(`INSERT INTO ludy_finance.journal_line (org_id, id, entry_id, line_no, account_code, debit, credit) VALUES ($1, 'jl2', 'j1', 2, '1111', 0, 1000)`, [orgId]);

    const res = await _runtime.query('finance.voucher.print_payload', ctx, { id: 'v1' });
    expect(res.template).toBe('02-TT');
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0].debitAccount).toBe('331');
    expect(res.lines[0].creditAccount).toBe('1111');
    expect(res.draftWatermark).toBe(false);
  });

  it('prints a reversed cash voucher with watermark', async () => {
    const { orgId, owner } = await setupOrg();
    await pool.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, 'e1', 'E1', true) ON CONFLICT (org_id, id) DO NOTHING`, [orgId]);
    const ctx = { orgId, userId: owner, memberRole: 'owner' as const };
    
    await pool.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, 'v1', 'e1', 'cash_receipt', '002', '2023-01-01', '1111', 1000)`, [orgId]);
    await pool.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date) VALUES ($1, 'j1', 'e1', 'finance.cash_voucher', 'v1', '2023-01-01')`, [orgId]);
    // reversed entry
    await pool.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, reverses_entry_id) VALUES ($1, 'j2', 'e1', 'finance.cash_voucher', 'v1', '2023-01-02', 'j1')`, [orgId]);

    const res = await _runtime.query('finance.voucher.print_payload', ctx, { id: 'v1' });
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('reversed');
  });

  it('prints a voided purchase document', async () => {
    const { orgId, owner } = await setupOrg();
    await pool.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, 'e1', 'E1', true) ON CONFLICT (org_id, id) DO NOTHING`, [orgId]);
    const ctx = { orgId, userId: owner, memberRole: 'owner' as const };
    
    await pool.query(`INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, currency, invoice_date) VALUES ($1, 'pd1', 'e1', 'purchase', 2000, 'VND', '2023-01-01')`, [orgId]);
    await pool.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, created_at, created_by) VALUES ($1, 'pd1', '2023-01-01', 'u1')`, [orgId]);

    const res = await _runtime.query('finance.voucher.print_payload', ctx, { id: 'pd1' });
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('voided');
  });

  it('prints pending cash voucher proposal returns draft', async () => {
    const { orgId, owner } = await setupOrg();
    await pool.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, 'e1', 'E1', true) ON CONFLICT (org_id, id) DO NOTHING`, [orgId]);
    const ctx = { orgId, userId: owner, memberRole: 'owner' as const };
    
    const payload = JSON.stringify({ type: 'cash_payment', date: '2023-01-01', cashAccount: '1111', total: '1000', description: 'test', lines: [{ account: '331', amount: '1000' }] });
    await pool.query(`INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, status, payload) VALUES ($1, 'p1', 'e1', 'finance.cash_voucher', 'pending', $2)`, [orgId, payload]);

    const res = await _runtime.query('finance.voucher.print_payload', ctx, { id: 'p1' });
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
  });

  it('cross org access returns 404', async () => {
    const { orgId, owner } = await setupOrg();
    const { orgId: org2 } = await setupOrg();
    await pool.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default) VALUES ($1, 'e1', 'E1', true) ON CONFLICT (org_id, id) DO NOTHING`, [orgId]);
    const ctx = { orgId: org2, userId: owner, memberRole: 'owner' as const };
    
    await pool.query(`INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, amount) VALUES ($1, 'v1', 'e1', 'cash_payment', '001', '2023-01-01', '1111', 1000)`, [orgId]);

    await expect(_runtime.query('finance.voucher.print_payload', ctx, { id: 'v1' })).rejects.toThrow('Không tìm thấy chứng từ');
  });
});
