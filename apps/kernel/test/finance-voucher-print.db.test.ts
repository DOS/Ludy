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
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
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

  const request = (command: string, input: any, orgId: string, owner: string) =>
    _runtime.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });

  const approve = async (proposalId: string, orgId: string, owner: string) => {
    const detail = await _runtime.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId });
    return _runtime.execute<any>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(owner), orgId }
    );
  };

  it('prints a cash voucher (02-TT)', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId } = await request('finance.cash_voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc',
      lines: [{ account: '331', amount: '1000' }]
    }, orgId, owner);
    const { voucherId } = await approve(proposalId, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.template).toBe('02-TT');
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]!.debitAccount).toBe('331');
    expect(res.lines[0]!.creditAccount).toBe('1111');
    expect(res.draftWatermark).toBe(false);
  });

  it('prints a reversed cash voucher with watermark', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId } = await request('finance.cash_voucher.record', {
      type: 'cash_receipt',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc 2',
      lines: [{ account: '131', amount: '1000' }]
    }, orgId, owner);
    const { voucherId, journalEntryId } = await approve(proposalId, orgId, owner);

    const { proposalId: revId } = await request('finance.journal.reverse', {
      entryId: journalEntryId,
      entryDate: '2023-01-02',
      reason: 'reverse test'
    }, orgId, owner);
    await approve(revId, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('reversed');
  });

  it('prints a voided purchase document', async () => {
    const { orgId, owner } = await setupOrg();
    const partyId = randomUUID();
    await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Test Party')`, [orgId, partyId]));
    
    const { proposalId } = await request('finance.purchase.record', {
      payload: {
        direction: 'purchase',
        invoiceDate: '2023-01-01',
        invoiceSeries: 'INV',
        invoiceNumber: '123',
        currency: 'VND',
        totalAmount: '2000',
        foreignTotal: '2000',
        paymentMethod: 'cash',
        party: { id: partyId, name: 'Test Party' },
        items: [{ description: 'test', amount: '2000', foreignAmount: '2000', vatRate: '0', vatAmount: '0', foreignVatAmount: '0', type: 'expense' }]
      },
      lineAccounts: [{ index: 0, account: '6422' }]
    }, orgId, owner);
    const { voucherId, journalEntryId } = await approve(proposalId, orgId, owner);
    
    // We reverse it to void it
    const { proposalId: revId } = await request('finance.journal.reverse', {
      entryId: journalEntryId,
      entryDate: '2023-01-02',
      reason: 'void test'
    }, orgId, owner);
    await approve(revId, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('voided'); // Wait! Reversing a purchase document marks it voided!
  });

  it('prints pending cash voucher proposal returns draft', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId: p1 } = await request('finance.cash_voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test',
      lines: [{ account: '331', amount: '1000' }]
    }, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: p1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
  });

  it('cross org access returns 404', async () => {
    const { orgId, owner } = await setupOrg();
    const { orgId: org2 } = await setupOrg();
    
    const { proposalId } = await request('finance.cash_voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc',
      lines: [{ account: '331', amount: '1000' }]
    }, orgId, owner);
    const { voucherId } = await approve(proposalId, orgId, owner);

    await expect(_runtime.query('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId: org2 })).rejects.toThrow('Không tìm thấy chứng từ');
  });
});
