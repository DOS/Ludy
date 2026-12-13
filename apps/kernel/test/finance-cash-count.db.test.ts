// SPDX-License-Identifier: AGPL-3.0-only
// The cash count worksheet (#8158 slice 1) on PostgreSQL 17: finance.cash_count.worksheet answers the book balance of each cash account (111) of one legal entity on a date, from the ledger. Entries dated after the
// date are not in it, a foreign-currency account is listed as not supported, the books in force on the date are named, a household on the income method reads the same ledger and a household without a cash book
// answers no balance. Read only: it writes nothing.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashCountWorksheet } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the cash count worksheet (#8158 slice 1)', () => {
  const dbName = `ludy_test_cash_count_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  type Org = { orgId: string; owner: string; member: string; entity: string };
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@cashcount.test`, name: null });

  async function org(regime: 'tt133' | 'tt99' = 'tt133'): Promise<Org> {
    const owner = await person('owner');
    const member = await person('member');
    const { orgId } = await createOrg(rt, asUser(owner), `Cửa hàng ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    if (regime === 'tt99') {
      await admin((c) => c.query("INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')", [orgId, entity]));
    }
    return { orgId, owner, member, entity };
  }

  // A balanced entry written by the database owner: `amount` in (debit) or out (credit) of `account`, against 511 or 6422.
  async function move(o: Org, entity: string, date: string, amount: string, direction: 'in' | 'out', account = '1111') {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'Thu chi tiền mặt', 'finance.journal_voucher', $4, $5)", [o.orgId, entry, date, randomUUID(), entity]);
      const cash = direction === 'in' ? [amount, '0'] : ['0', amount];
      const other = direction === 'in' ? ['0', amount] : [amount, '0'];
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, $3, $4, $5, NULL, $8), ($1, $2, 2, $6, $7, $9, NULL, $8)`,
        [o.orgId, entry, account, cash[0], cash[1], direction === 'in' ? '511' : '6422', other[0], entity, other[1]],
      );
      const periodMonth = `${date.slice(0, 7)}-01`;
      await c.query(
        `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1), ($1, $2, $3, $8, $5, $9, $10, 1)`,
        [o.orgId, entity, entry, account, periodMonth, cash[0], cash[1], direction === 'in' ? '511' : '6422', other[0], other[1]],
      );
      await c.query('COMMIT');
    });
  }
  const worksheet = (o: Org, input: Record<string, unknown>, user = o.member) => rt.query<CashCountWorksheet>('finance.cash_count.worksheet', input, { actor: asUser(user), orgId: o.orgId });
  const entries = (o: Org) => admin(async (c) => (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId])).rows[0]?.n);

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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('answers the balance of the cash account up to the date, leaving out what is dated later', async () => {
    const o = await org();
    await move(o, o.entity, '2026-10-01', '5000000', 'in');
    await move(o, o.entity, '2026-10-03', '1200000', 'out');
    await move(o, o.entity, '2026-10-20', '700000', 'in');
    expect(await worksheet(o, { date: '2026-10-05' })).toMatchObject({ books: 'tt133', bookAvailable: true, legalEntityId: o.entity, accounts: [{ account: '1111', bookBalance: '3800000', supported: true }] });
    expect((await worksheet(o, { date: '2026-10-31' })).accounts).toEqual([{ account: '1111', bookBalance: '4500000', supported: true }]);
    // Before the first entry the dong account is still offered, at zero, so a new shop can count its box.
    expect((await worksheet(o, { date: '2026-09-30' })).accounts).toEqual([{ account: '1111', bookBalance: '0', supported: true }]);
  });

  it('lists a foreign-currency account as not supported, and writes nothing', async () => {
    const o = await org();
    await move(o, o.entity, '2026-10-01', '2500000', 'in');
    await move(o, o.entity, '2026-10-02', '1000', 'in', '1112');
    const before = await entries(o);
    const sheet = await worksheet(o, { date: '2026-10-05' });
    expect(sheet.accounts).toEqual([
      { account: '1111', bookBalance: '2500000', supported: true },
      { account: '1112', bookBalance: '1000', supported: false },
    ]);
    expect(await entries(o)).toBe(before);
  });

  it('names the books under Circular 99, whose chart keeps cash on 111 with no sub-account, so 111 is the account offered', async () => {
    const o = await org('tt99');
    expect(await worksheet(o, { date: '2026-10-05' })).toMatchObject({ books: 'tt99', bookAvailable: true, accounts: [{ account: '111', bookBalance: '0', supported: true }] });
    await move(o, o.entity, '2026-10-01', '2500000', 'in', '111');
    expect((await worksheet(o, { date: '2026-10-05' })).accounts).toEqual([{ account: '111', bookBalance: '2500000', supported: true }]);
  });

  it('reads one entity only: another entity or another org never adds to the balance, and a named entity of another org is refused', async () => {
    const a = await org();
    const b = await org();
    await move(a, a.entity, '2026-10-01', '900000', 'in');
    await move(b, b.entity, '2026-10-01', '123', 'in');
    expect((await worksheet(a, { date: '2026-10-05' })).accounts).toEqual([{ account: '1111', bookBalance: '900000', supported: true }]);
    await expect(worksheet(a, { date: '2026-10-05', legalEntityId: b.entity })).rejects.toBeDefined();
  });

  it('gives a household on the income method the ledger balance of 111, and a household without a cash book no balance', async () => {
    const o = await org();
    const income = randomUUID();
    const plain = randomUUID();
    await admin(async (c) => {
      for (const [id, name, group, method] of [[income, 'Hộ Theo Thu Nhập', 3, 'income'], [plain, 'Hộ Nhóm Một', 1, null]] as const) {
        await c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, $3, 'household', $4)", [o.orgId, id, name, o.owner]);
        await c.query("INSERT INTO ludy_finance.household_profile (org_id, legal_entity_id, effective_from, tax_group, pit_method, trades) VALUES ($1, $2, '2026-01-01', $3, $4, ARRAY['goods'])", [o.orgId, id, group, method]);
      }
    });
    await move(o, income, '2026-09-12', '500000', 'in', '111');
    await move(o, income, '2026-09-13', '200000', 'out', '111');
    expect(await worksheet(o, { date: '2026-09-30', legalEntityId: income }, o.owner)).toMatchObject({ books: 'household', bookAvailable: true, accounts: [{ account: '111', bookBalance: '300000', supported: true }] });
    expect(await worksheet(o, { date: '2026-09-30', legalEntityId: plain }, o.owner)).toEqual({ date: '2026-09-30', legalEntityId: plain, books: 'household', bookAvailable: false, accounts: [] });
  });
});
