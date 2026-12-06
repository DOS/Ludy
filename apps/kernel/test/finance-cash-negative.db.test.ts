// SPDX-License-Identifier: AGPL-3.0-only
// Cash on hand below zero (#6769), on PostgreSQL 17: a cash payment voucher that would take a cash account (1111) below zero on its date or on a later day carries a non-blocking warning (cash_balance.negative)
// with the first day and the shortfall, and the month-close checklist has a cash row, a count of days, only for a month in which the balance ended some day below zero. Nothing is refused.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Check, MonthClose } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('cash on hand below zero (#6769)', () => {
  const dbName = `ludy_test_cash_neg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string; entity: string };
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@cash.test`, name: null });

  // A balanced entry of the ledger written by the database owner (no voucher is needed to read the cash book): `cash` in or out of 1111 against another account.
  async function move(date: string, amount: string, direction: 'in' | 'out') {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, 'finance.journal_voucher', $5, $6)`, [
        o.orgId,
        entry,
        date,
        direction === 'in' ? 'Thu tiền mặt' : 'Chi tiền mặt',
        randomUUID(),
        o.entity,
      ]);
      const [cash, other] = direction === 'in' ? [[amount, '0'], ['0', amount]] : [['0', amount], [amount, '0']];
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '1111', $3, $4, NULL, $7), ($1, $2, 2, $5, $6, $8, NULL, $7)`,
        [o.orgId, entry, cash?.[0], cash?.[1], direction === 'in' ? '511' : '6422', other?.[0], o.entity, other?.[1]],
      );
      await c.query('COMMIT');
    });
  }

  // The cash payment voucher a member asks for, and the warnings its proposal carries.
  async function checksOf(type: 'cash_payment' | 'bank_debit', date: string, amount: string): Promise<Check[]> {
    const cashAccount = type === 'cash_payment' ? '1111' : '1121';
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.voucher.record', input: { type, date, cashAccount, description: 'Chi văn phòng phẩm', lines: [{ account: '6422', amount }] } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const rows = await admin(async (c) => (await c.query<{ checks: Check[] | null }>(`SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [o.orgId, asked.proposalId])).rows);
    return rows[0]?.checks ?? [];
  }
  const cashChecks = (checks: Check[]) => checks.filter((c) => c.code === 'cash_balance.negative');
  const close = (month: string) => rt.query<MonthClose>('finance.month_close', { month }, { actor: asUser(o.owner), orgId: o.orgId });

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
    const member = await person('member');
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    o = { orgId, owner, member, entity };
    // October 2026: 3,000,000 paid out on the 5th before the 4,000,000 that came in on the 9th (a receipt recorded after the payment it funded).
    await move('2026-10-05', '3000000', 'out');
    await move('2026-10-09', '4000000', 'in');
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('warns on a cash payment that takes 1111 below zero on its date, with the first day and the shortfall, and still asks for it', async () => {
    // 1,000,000 is on hand on the 20th; paying 2,000,000 that day leaves -1,000,000.
    const checks = cashChecks(await checksOf('cash_payment', '2026-10-20', '2000000'));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ id: 'cash_balance', status: 'warn', code: 'cash_balance.negative', params: { account: '1111', date: '2026-10-20', amount: '1000000' } });
    expect(checks[0]?.message).toContain('1.000.000 đồng');
  });

  it('warns on a payment dated early that takes the cash from a later day, and on one dated before the money came in', async () => {
    // 500,000 on the 12th: fine that day (1,000,000 on hand) and every later day.
    expect(cashChecks(await checksOf('cash_payment', '2026-10-12', '500000'))).toEqual([]);
    // 1,500,000 on the 7th: the balance is already -3,000,000 that day, so it is -4,500,000 from the 7th.
    expect(cashChecks(await checksOf('cash_payment', '2026-10-07', '1500000'))[0]?.params).toEqual({ account: '1111', date: '2026-10-07', amount: '4500000' });
    // 1,000,000 on the 12th is exactly what is left: never negative.
    expect(cashChecks(await checksOf('cash_payment', '2026-10-12', '1000000'))).toEqual([]);
  });

  it('raises nothing on a payment that is not in cash', async () => {
    expect(cashChecks(await checksOf('bank_debit', '2026-10-07', '9000000'))).toEqual([]);
  });

  it('asks nothing of a cash book that has had no money paid in, whatever is paid out', async () => {
    const { orgId } = await createOrg(rt, asUser(o.owner), `Org Empty ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, o.member, 'member']));
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.voucher.record', input: { type: 'cash_payment', date: '2026-10-20', cashAccount: '1111', description: 'Chi văn phòng phẩm', lines: [{ account: '6422', amount: '2000000' }] } },
      { actor: asUser(o.member), orgId, idempotencyKey: randomUUID() },
    );
    const rows = await admin(async (c) => (await c.query<{ checks: Check[] | null }>(`SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [orgId, asked.proposalId])).rows);
    expect(cashChecks(rows[0]?.checks ?? [])).toEqual([]);
  });

  it('adds the cash row to the month close only for the month in which the balance ended a day below zero, counting the days', async () => {
    // The 5th, 6th, 7th and 8th ended below zero (-3,000,000); the 9th brought it back to 1,000,000.
    const october = await close('2026-10');
    expect(october.items.find((i) => i.key === 'cash')).toEqual({ key: 'cash', count: 4, period: null });
    // Before the first movement, and after the balance recovered: no cash row at all.
    expect((await close('2026-09')).items.some((i) => i.key === 'cash')).toBe(false);
    expect((await close('2026-11')).items.some((i) => i.key === 'cash')).toBe(false);
  });

  it('counts the days a negative balance lasts into the next month', async () => {
    // A payment of 2,000,000 on 28 October with only 1,000,000 on hand: -1,000,000 from the 28th, through the end of October (4 days) and every day of November until a receipt.
    await move('2026-10-28', '2000000', 'out');
    expect((await close('2026-10')).items.find((i) => i.key === 'cash')?.count).toBe(4 + 4);
    expect((await close('2026-11')).items.find((i) => i.key === 'cash')?.count).toBe(30);
    await move('2026-11-10', '1500000', 'in');
    // Back to +500,000 on the 10th: negative on 1 to 9 November only.
    expect((await close('2026-11')).items.find((i) => i.key === 'cash')?.count).toBe(9);
  });
});
