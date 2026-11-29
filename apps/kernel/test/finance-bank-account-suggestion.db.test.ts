// SPDX-License-Identifier: AGPL-3.0-only
// The accounts a bank statement line with no party may be booked to (finance.bank.account_suggestion, #5421), on PostgreSQL 17: code decides whether a line is one to suggest for (open, whole dong, no party,
// books with a list), the options (a closed per-direction list intersected with the chart the entity keeps its books under on the line's date, TT133 or TT99, never a party, cash or bank account) and the
// built-in keyword's pick. It reads only: nothing is written, no proposal is made. A viewer cannot ask, another org's line is not found, and a pending voucher proposal makes the line ineligible.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BankAccountSuggestRead } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { BANK_LINE_ACCOUNT_CODES } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('account suggestion for a bank line with no party (#5421)', () => {
  const dbName = `ludy_test_bank_account_suggest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string; viewer: string };
  let other: { orgId: string; owner: string };
  let defaultEntity = '';
  let tt99Entity = '';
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@account-suggest.test`, name: null });

  // One statement line of the 1121 bank account, in the default entity unless an entity is given.
  async function line(description: string, amount: string, entity: string | null = null, orgId = o.orgId, date = '2026-11-05'): Promise<string> {
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount${entity ? ', legal_entity_id' : ''})
         VALUES ($1, '1121', $2, 1, $3, $4, $5${entity ? ', $6' : ''}) RETURNING id`,
        entity ? [orgId, randomUUID(), date, description, amount, entity] : [orgId, randomUUID(), date, description, amount],
      ),
    );
    return String(rows[0]?.id);
  }
  const suggest = (bankLineId: string, user = o.owner, orgId = o.orgId) =>
    rt.query<BankAccountSuggestRead>('finance.bank.account_suggestion', { bankLineId }, { actor: asUser(user), orgId });
  const codes = (read: BankAccountSuggestRead) => read.options.map((option) => option.code);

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
    o = { orgId, owner, member: await person('member'), viewer: await person('viewer') };
    for (const [user, role] of [
      [o.member, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    defaultEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    // A second legal entity whose books are Circular 99 from the start of the year.
    tt99Entity = String(
      (await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Công ty TT99', 'company', $2) RETURNING id`, [orgId, owner]))).rows[0]?.id,
    );
    await admin((c) => c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`, [orgId, tt99Entity]));
    const lone = await person('lone');
    other = { orgId: (await createOrg(rt, asUser(lone), `Org ${randomUUID().slice(0, 6)}`)).orgId, owner: lone };
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers a TT133 entity the money-out accounts of its chart, and the keyword that names a bank fee', async () => {
    const read = await suggest(await line('PHI DUY TRI TAI KHOAN T11/2026', '-55000', defaultEntity));
    expect(read.eligible).toBe(true);
    expect(read.direction).toBe('out');
    expect(read.description).toBe('PHI DUY TRI TAI KHOAN T11/2026');
    expect(read.keyword?.code).toBe('6422');
    expect(codes(read)).toEqual(expect.arrayContaining(['6422', '635']));
    for (const code of codes(read)) expect(BANK_LINE_ACCOUNT_CODES.tt133.out).toContain(code);
    for (const option of read.options) expect(option.name.length).toBeGreaterThan(0);
    // Never a party account, a cash or bank account, or income on a payment.
    expect(codes(read).filter((code) => /^(131|331|111|112|515|711)/.test(code))).toEqual([]);
  });

  it('offers deposit interest and other income for money in, and names the keyword for deposit interest', async () => {
    const read = await suggest(await line('LAI TIEN GUI KKH THANG 11', '12345'));
    expect(read.eligible).toBe(true);
    expect(read.direction).toBe('in');
    expect(read.keyword?.code).toBe('515');
    for (const code of codes(read)) expect(BANK_LINE_ACCOUNT_CODES.tt133.in).toContain(code);
    expect(codes(read)).toContain('515');
  });

  it('offers options and no keyword for a line whose words name nothing', async () => {
    const read = await suggest(await line('Chuyen khoan cho ban Nam', '-1000000'));
    expect(read.eligible).toBe(true);
    expect(read.keyword).toBeNull();
    expect(read.options.length).toBeGreaterThan(1);
  });

  it('reads a TT99 entity against the Circular 99 chart: its own expense codes, never TT133 6421 or 6422', async () => {
    const read = await suggest(await line('PHI DUY TRI TAI KHOAN', '-55000', tt99Entity));
    expect(read.eligible).toBe(true);
    for (const code of codes(read)) expect(BANK_LINE_ACCOUNT_CODES.tt99.out).toContain(code);
    expect(codes(read)).not.toContain('6422');
    expect(codes(read)).not.toContain('6421');
    expect(codes(read)).toContain('6427');
    expect(read.keyword?.code).toBe('6427');
  });

  it('offers nothing for an amount with fractions of a dong', async () => {
    const read = await suggest(await line('PHI DUY TRI TAI KHOAN', '-55000.5'));
    expect(read).toMatchObject({ eligible: false, options: [], keyword: null });
  });

  it('offers nothing for a line a pending voucher proposal already names', async () => {
    const id = await line('PHI NGAN HANG', '-77000');
    expect((await suggest(id)).eligible).toBe(true);
    await rt.execute(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: { type: 'bank_debit', date: '2026-11-05', cashAccount: '1121', description: 'Phi ngan hang', lines: [{ account: '6422', amount: '77000' }], bankLineId: id },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(await suggest(id)).toMatchObject({ eligible: false, options: [], keyword: null });
  });

  it('reads and writes nothing else: no proposal, no journal entry', async () => {
    const id = await line('Thanh toan dich vu', '-250000');
    const count = async (table: string) => Number((await admin((c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE org_id = $1`, [o.orgId]))).rows[0]?.n);
    const before = [await count('ludy_kernel.proposal'), await count('ludy_finance.journal_entry'), await count('ludy_finance.bank_line')];
    await suggest(id);
    expect([await count('ludy_kernel.proposal'), await count('ludy_finance.journal_entry'), await count('ludy_finance.bank_line')]).toEqual(before);
  });

  it('does not find the line of an entity a member is limited away from, and reads the line of the entity they may see', async () => {
    const scoped = await person('scoped');
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, scoped]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [o.orgId, scoped, tt99Entity, o.owner]);
    });
    const hidden = await line('PHI NGAN HANG', '-10000', defaultEntity);
    const visible = await line('PHI NGAN HANG', '-10000', tt99Entity);
    await expect(suggest(hidden, scoped)).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND' });
    expect((await suggest(visible, scoped)).eligible).toBe(true);
    // The owner reads both.
    expect((await suggest(hidden)).eligible).toBe(true);
  });

  it('is open to an owner, an admin-side member and no viewer; another org does not find the line', async () => {
    const id = await line('PHI NGAN HANG', '-10000');
    expect((await suggest(id, o.member)).eligible).toBe(true);
    await expect(suggest(id, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(suggest(id, other.owner, other.orgId)).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND' });
  });
});
