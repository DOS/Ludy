// SPDX-License-Identifier: AGPL-3.0-only
// The account ledger window and the journal pages (#8172) on PostgreSQL 17.
// - finance.ledger.account now reads only the balances and the entries that touch the account and its sub-accounts. On a seeded ledger (sub-accounts, parties, a reversal, an opening balance, a multi-line entry,
//   a second legal entity) its answer must equal, field for field, what the whole-period read (finance.ledger.book, the old path) gives for the same account: opening, turnover, closing, every line, its running
//   balance and counter accounts. A window cuts `lines` only: the figures are those of the whole account.
// - finance.journal.list pages with a cursor and finance.journal.count applies the same filters: the pages are disjoint, in the order of the unpaged list, and add up to the count.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type AccountLedgerView, type LedgerBook } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type AccountPage = AccountLedgerView & { total: number; offset: number };
type JournalEntry = { id: string; entryDate: string };

suite('the account ledger window and the journal pages (#8172)', () => {
  const dbName = `ludy_test_ledger_window_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  type Org = { orgId: string; owner: string; entity: string; branch: string; p1: string; p2: string };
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
  const query = <T>(o: Org, name: string, input: unknown) => rt.query<T>(name, input, { actor: asUser(o.owner), orgId: o.orgId });
  const account = (o: Org, input: Record<string, unknown>) => query<AccountPage>(o, 'finance.ledger.account', { period: '2026-09', ...input });
  const book = (o: Org, legalEntityId: string) => query<LedgerBook>(o, 'finance.ledger.book', { period: '2026-09', legalEntityId });

  type Line = [account: string, debit: string, credit: string, party?: string];
  // One balanced entry written by the database owner, in its own transaction (so its created_at is its own).
  async function post(o: Org, entity: string, date: string, description: string, lines: Line[], reverses: string | null = null): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const entry = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, $3, 'finance.journal_voucher', $4, $5, $6) RETURNING id",
          [o.orgId, date, description, randomUUID(), entity, reverses],
        )
      ).rows[0]?.id as string;
      let lineNo = 1;
      for (const [code, debit, credit, party] of lines) {
        await c.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
          o.orgId,
          entry,
          lineNo++,
          code,
          debit,
          credit,
          party ?? null,
          entity,
        ]);
      }
      await syncPeriodBalanceDelta(c, o.orgId, entry);
      await c.query('COMMIT');
      return entry;
    });
  }

  let o: Org;
  let purchase: string;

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

    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@window.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Sổ cái ${randomUUID().slice(0, 6)}`);
    const ids = await admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      const branch = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner])).rows[0]?.id as string;
      const parties = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, source_trust) VALUES ($1, 'Khách A', 'external'), ($1, 'Nhà cung cấp B', 'external') RETURNING id", [orgId])).rows;
      return { entity, branch, p1: parties[0]?.id as string, p2: parties[1]?.id as string };
    });
    o = { orgId, owner, ...ids };
    for (const [parentCode, code, name] of [['331', '331.NCC', 'Phải trả nhóm A'], ['6422', '6422.MKT', 'Chi phí marketing']] as const) {
      await rt.execute('finance.account.create', { parentCode, code, name }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    }

    // Before the period: cash in, and 100,000 owed to supplier B (the opening balance of 331 and 111).
    await post(o, o.entity, '2026-08-20', 'Vốn góp', [['111', '5000000', '0'], ['411', '0', '5000000']]);
    await post(o, o.entity, '2026-08-25', 'Mua chịu kỳ trước', [['156', '100000', '0'], ['331', '0', '100000', o.p2]]);
    // In the period.
    await post(o, o.entity, '2026-09-02', 'Bán chịu', [['131', '1000000', '0', o.p1], ['511', '0', '1000000']]);
    purchase = await post(o, o.entity, '2026-09-03', 'Mua hàng chịu', [['156', '300000', '0'], ['331', '0', '300000', o.p2]]);
    await post(o, o.entity, '2026-09-04', 'Chi marketing', [['6422.MKT', '50000', '0'], ['111', '0', '50000']]);
    await post(o, o.entity, '2026-09-05', 'Trả nhà cung cấp B qua tiểu khoản', [['331.NCC', '40000', '0', o.p2], ['112', '0', '40000']]);
    // A reversal mirrors the entry it reverses line by line (the database checks it): the same accounts in the same order with the sides swapped.
    await post(o, o.entity, '2026-09-06', 'Đảo mua hàng', [['156', '0', '300000'], ['331', '300000', '0', o.p2]], purchase);
    // One entry with several lines on both sides: the counter accounts of each line.
    await post(o, o.entity, '2026-09-07', 'Mua hàng có thuế', [['156', '200000', '0'], ['133', '20000', '0'], ['331', '0', '220000', o.p2]]);
    // The branch holds its own lines on the same accounts: they must never reach the first entity's ledger.
    await post(o, o.branch, '2026-09-03', 'Chi nhánh thu tiền', [['111', '777000', '0'], ['331', '0', '777000', o.p2]]);
    await post(o, o.branch, '2026-08-30', 'Chi nhánh kỳ trước', [['111', '1000', '0'], ['411', '0', '1000']]);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('gives each account the figures of the whole-period read: opening, turnover, closing, every line, running balance and counter accounts', async () => {
    for (const legalEntityId of [o.entity, o.branch]) {
      const whole = await book(o, legalEntityId);
      const codes = whole.ledgers.map((l) => l.account.code);
      expect(codes.length).toBeGreaterThan(0);
      for (const expected of whole.ledgers) {
        const filtered = await account(o, { accountCode: expected.account.code, legalEntityId });
        expect(filtered, `${expected.account.code} of ${legalEntityId}`).toEqual({ ...expected, total: expected.lines.length, offset: 0 });
      }
    }
    const first = await book(o, o.entity);
    const codes = first.ledgers.map((l) => l.account.code);
    // The parent rolls up its sub-accounts (331 with 331.NCC, 642 with 6422 and 6422.MKT), a party sub-ledger (131, 331) carries party names, and the reversal is marked.
    // (Top-level accounts are the three-digit ones: 642 holds 6422 and its sub-account 6422.MKT.)
    for (const code of ['111', '131', '331', '642']) expect(codes).toContain(code);
    const payables = await account(o, { accountCode: '331', legalEntityId: o.entity });
    expect(payables.lines.some((l) => l.accountCode === '331.NCC')).toBe(true);
    expect(payables.lines.some((l) => l.partyName === 'Nhà cung cấp B')).toBe(true);
    expect(payables.lines.some((l) => l.reversal)).toBe(true);
    // 100,000 opening, +300,000 +220,000 credits, -300,000 reversal -40,000 sub-account debit: credit balance 280,000 (shown negative).
    expect(payables).toMatchObject({ opening: '-100000', debit: '340000', credit: '520000', closing: '-280000' });
    // The branch's 777,000 never reaches the first entity.
    expect(payables.credit).not.toContain('777');
  });

  it('gives a sub-account its own lines, balances and counter accounts, and nothing of its parent', async () => {
    const sub = await account(o, { accountCode: '331.NCC', legalEntityId: o.entity });
    expect(sub).toMatchObject({ account: { code: '331.NCC' }, opening: '0', debit: '40000', credit: '0', closing: '40000', total: 1 });
    expect(sub.lines).toHaveLength(1);
    expect(sub.lines[0]).toMatchObject({ accountCode: '331.NCC', counterAccounts: ['112'], debit: '40000', credit: '0', balance: '40000', partyName: 'Nhà cung cấp B' });
    const marketing = await account(o, { accountCode: '6422.MKT', legalEntityId: o.entity });
    expect(marketing).toMatchObject({ debit: '50000', credit: '0', closing: '50000', total: 1 });
  });

  it('cuts a window out of the lines and leaves every figure and running balance those of the whole account', async () => {
    const full = await account(o, { accountCode: '331', legalEntityId: o.entity });
    expect(full.total).toBe(full.lines.length);
    expect(full.total).toBeGreaterThanOrEqual(4);
    const rest = { ...full, lines: undefined };
    const windows: AccountPage[] = [];
    for (let offset = 0; offset < full.total; offset += 2) windows.push(await account(o, { accountCode: '331', legalEntityId: o.entity, offset, limit: 2 }));
    for (const [i, w] of windows.entries()) {
      expect({ ...w, lines: undefined, offset: 0 }).toEqual({ ...rest, offset: 0 });
      expect(w.offset).toBe(i * 2);
      expect(w.lines.length).toBeLessThanOrEqual(2);
    }
    expect(windows.flatMap((w) => w.lines)).toEqual(full.lines);
    const beyond = await account(o, { accountCode: '331', legalEntityId: o.entity, offset: full.total + 10, limit: 5 });
    expect(beyond.lines).toEqual([]);
    expect(beyond.total).toBe(full.total);
  });

  it('refuses an account that is not in the chart, and an entity of another org', async () => {
    await expect(account(o, { accountCode: '999', legalEntityId: o.entity })).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    await expect(account(o, { accountCode: '111', legalEntityId: randomUUID() })).rejects.toBeDefined();
  });

  it('pages the journal with a cursor: disjoint pages in the order of the unpaged list, adding up to the count', async () => {
    // 25 entries written in ONE transaction share their created_at and the date of 5 days: the cursor must hold across those ties.
    await admin(async (c) => {
      await c.query('BEGIN');
      for (let i = 0; i < 25; i++) {
        const entry = (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, DATE '2026-10-01' + $2::int, $3, 'finance.journal_voucher', $4, $5) RETURNING id",
            [o.orgId, i % 5, `Lô ${i}`, randomUUID(), o.entity],
          )
        ).rows[0]?.id as string;
        await c.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 1, '111', 10, 0, $3), ($1, $2, 2, '511', 0, 10, $3)", [o.orgId, entry, o.entity]);
        await syncPeriodBalanceDelta(c, o.orgId, entry);
      }
      await c.query('COMMIT');
    });
    const filters: Array<Record<string, unknown>> = [{ legalEntityId: o.entity }, { legalEntityId: o.entity, from: '2026-10-01', to: '2026-10-03' }, { legalEntityId: o.branch }, { legalEntityId: o.entity, from: '2026-09-01', to: '2026-09-30' }];
    for (const filter of filters) {
      const all = await query<JournalEntry[]>(o, 'finance.journal.list', filter);
      const { total } = await query<{ total: number }>(o, 'finance.journal.count', filter);
      expect(total).toBe(all.length);
      const pages: JournalEntry[][] = [];
      let before: string | undefined;
      for (let guard = 0; guard < 50; guard++) {
        const page = await query<JournalEntry[]>(o, 'finance.journal.list', { ...filter, limit: 7, ...(before ? { before } : {}) });
        if (page.length === 0) break;
        pages.push(page);
        before = page[page.length - 1]?.id;
        if (page.length < 7) break;
      }
      const ids = pages.flat().map((e) => e.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(all.map((e) => e.id));
      expect(ids.length).toBe(total);
    }
    // The first entity's journal includes the reversal and the other entity's entries are not counted in it.
    const first = await query<JournalEntry[]>(o, 'finance.journal.list', { legalEntityId: o.entity });
    expect(first.length).toBeGreaterThan(25);
    expect((await query<{ total: number }>(o, 'finance.journal.count', { legalEntityId: o.branch })).total).toBe(2);
  });

  it('refuses a cursor that names no entry of the org or of the entity asked for', async () => {
    await expect(query(o, 'finance.journal.list', { legalEntityId: o.entity, limit: 5, before: randomUUID() })).rejects.toMatchObject({ code: 'JOURNAL_CURSOR_NOT_FOUND' });
    // Nor one of another entity of the org: the cursor is for the entity asked for.
    const branchEntry = (await query<JournalEntry[]>(o, 'finance.journal.list', { legalEntityId: o.branch }))[0];
    expect(branchEntry).toBeDefined();
    await expect(query(o, 'finance.journal.list', { legalEntityId: o.entity, limit: 5, before: branchEntry?.id })).rejects.toMatchObject({ code: 'JOURNAL_CURSOR_NOT_FOUND' });
  });
});
