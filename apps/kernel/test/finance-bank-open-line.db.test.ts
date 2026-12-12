// SPDX-License-Identifier: AGPL-3.0-only
// The open rule of a bank statement line in SQL (modules/finance/src/bank-open-line.ts, #8167) on PostgreSQL 17, and the bound of the batch bank matching (finance.bank.match_groups, finance.bank.suggestions).
// The helper keeps only open lines BEFORE a query limits its rows, so it must agree with the rule bankLineStates applies to a batch of ids (what finance.bank.lines shows as each line's state): a line is open unless an
// unreversed bank voucher settles it (as its own line or as the counter line of a pair), or a pending voucher proposal names it (the id compared without case, own or counter line). finance.bank.open_lines and the
// month close's unbooked count use the same helper, so the count of open lines must equal the lines the state rule calls open. The bound: the first 500 lines of a period were read before the open check, so a period whose first
// 500 lines are all booked showed no open line and said "more"; now the first 500 OPEN lines are read, and `more` means the period holds more than 500 open lines.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database (CI only: a run without it is skipped, not passed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BankLines, BankLineVoucher, BankMatchGroups, BankOpenLines } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the open rule of a bank line in SQL and the bound of the batch matching (#8167)', () => {
  const dbName = `ludy_test_bank_open_line_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  let entity = '';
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
  // The triggers and foreign keys are set aside for the rows a test writes straight into the books' tables, as other database tests do.
  const unguarded = <T>(fn: (c: pg.Client) => Promise<T>) =>
    admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });

  // One statement line of a bank account on a day; returns its id.
  const line = (bankAccount: string, date: string, position: number, amount = '1000'): Promise<string> =>
    admin(async (c) => (await c.query<{ id: string }>(`INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [orgId, bankAccount, randomUUID(), position, date, `dong ${position}`, amount])).rows[0]?.id as string);

  // A voucher proposal that is pending and names the line (`key`: bankLineId or counterBankLineId), the id written as given.
  const pending = (key: 'bankLineId' | 'counterBankLineId', id: string) =>
    admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, legal_entity_id, eligible_approvers, authors) VALUES ($1, 'finance.cash_voucher', 'finance.voucher.record', 'pending', 'Phiếu thử', $2::jsonb, $3, ARRAY[$4::uuid], '[]')`,
        [orgId, JSON.stringify({ [key]: id }), entity, owner],
      ),
    );

  // A posted bank voucher settling the line (as its own line, or as the counter line of a pair, which the table only allows beside a different own line: a settled line of the 1122 account is made for it), with the entry
  // of the voucher; `reversedOn` adds the entry that reverses it.
  let pairSeq = 900;
  async function settle(lineId: string, how: 'own' | 'counter', reversedOn?: string): Promise<void> {
    const voucher = randomUUID();
    const entry = randomUUID();
    const ownLine = how === 'own' ? lineId : await line('1122', '2026-10-15', pairSeq++);
    const counterLine = how === 'counter' ? lineId : null;
    await unguarded(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, number, voucher_date, cash_account, description, amount, bank_line_id, counter_bank_line_id)
         VALUES ($1, $2, 'bank_debit', 1 + (SELECT count(*) FROM ludy_finance.cash_voucher WHERE org_id = $1), '2026-10-05', '1121', 'Phiếu thử', 1000, $3, $4)`,
        [orgId, voucher, ownLine, counterLine],
      );
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, '2026-10-05', 'Phiếu thử', 'finance.cash_voucher', $3, $4)`, [orgId, entry, voucher, entity]);
      if (reversedOn) {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, $3::date, 'Đảo phiếu thử', 'finance.cash_voucher', $4, $5, $6)`,
          [orgId, randomUUID(), reversedOn, randomUUID(), entity, entry],
        );
      }
    });
  }

  // Many lines of one account and period at once: positions 1..count on one day, the first `booked` of them held by a pending voucher proposal.
  async function bulk(bankAccount: string, date: string, count: number, booked: number): Promise<void> {
    const importId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount)
         SELECT $1, $2, $3, g, $4::date, 'dong ' || g, 1000 FROM generate_series(1, $5::int) g`,
        [orgId, bankAccount, importId, date, count],
      );
      if (booked > 0) {
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, legal_entity_id, eligible_approvers, authors)
           SELECT $1, 'finance.cash_voucher', 'finance.voucher.record', 'pending', 'Phiếu thử', jsonb_build_object('bankLineId', l.id), $2, ARRAY[$3::uuid], '[]'
           FROM ludy_finance.bank_line l WHERE l.org_id = $1 AND l.bank_account = $4 AND l.import_id = $5 AND l.position <= $6::int`,
          [orgId, entity, owner, bankAccount, importId, booked],
        );
      }
    });
  }

  const groups = (bankAccount: string, period: string) => rt.query<BankMatchGroups>('finance.bank.match_groups', { bankAccount, period }, { actor: asUser(owner), orgId });
  const suggestions = (bankAccount: string, period: string) => rt.query<BankLineVoucher[]>('finance.bank.suggestions', { bankAccount, period }, { actor: asUser(owner), orgId });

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
    owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@bank-open-line.test`, name: null });
    ({ orgId } = await createOrg(rt, asUser(owner), 'Dòng sao kê còn mở'));
    entity = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps a line open unless an unreversed voucher settles it or a pending proposal names it, the same as the state rule, and counts the same lines in open_lines', async () => {
    const open = await line('1121', '2026-10-01', 1);
    const proposed = await line('1121', '2026-10-02', 2);
    const proposedCounter = await line('1121', '2026-10-03', 3);
    const settled = await line('1121', '2026-10-04', 4);
    const settledCounter = await line('1121', '2026-10-05', 5);
    const reversed = await line('1121', '2026-10-06', 6);
    const reversedLate = await line('1121', '2026-10-07', 7);
    // The proposal's payload keeps the id as the caller wrote it: in capitals it still names the line.
    await pending('bankLineId', proposed.toUpperCase());
    await pending('counterBankLineId', proposedCounter);
    await settle(settled, 'own');
    await settle(settledCounter, 'counter');
    // A reversed voucher frees its line.
    await settle(reversed, 'own', '2026-10-20');
    await settle(reversedLate, 'own', '2026-11-20');

    const lines = await rt.query<BankLines>('finance.bank.lines', { bankAccount: '1121', period: '2026-10' }, { actor: asUser(owner), orgId });
    const statusOf = Object.fromEntries(lines.lines.map((l) => [l.id, l.state.status]));
    expect(statusOf[open]).toBe('open');
    expect(statusOf[proposed]).toBe('proposed');
    expect(statusOf[proposedCounter]).toBe('proposed');
    expect(statusOf[settled]).toBe('matched');
    expect(statusOf[settledCounter]).toBe('matched');
    expect(statusOf[reversed]).toBe('open');
    expect(statusOf[reversedLate]).toBe('open');
    const openByState = lines.lines.filter((l) => l.state.status === 'open').length;
    expect(openByState).toBe(3);

    const counted = await rt.query<BankOpenLines>('finance.bank.open_lines', {}, { actor: asUser(owner), orgId });
    expect(counted.accounts.find((a) => a.bankAccount === '1121')?.open).toBe(openByState);
    // The batch reads of the account see only those open lines: nothing here is cut.
    expect((await groups('1121', '2026-10')).more).toBe(false);
    expect(await suggestions('1121', '2026-10')).toEqual([]);
  });

  it('reads the first 500 OPEN lines: a period whose first 500 lines are all booked is not "more" when it holds few open ones', async () => {
    await bulk('1122', '2026-09-10', 505, 501);
    expect((await groups('1122', '2026-09')).more).toBe(false);
    expect(await suggestions('1122', '2026-09')).toEqual([]);
  }, 120_000);

  it('says "more" only when the period holds more than 500 open lines', async () => {
    await bulk('1122', '2026-08-10', 501, 0);
    expect((await groups('1122', '2026-08')).more).toBe(true);
    // Exactly 500 open lines behind 501 booked ones: all are read, nothing is left out.
    await bulk('1122', '2026-07-10', 1001, 501);
    expect((await groups('1122', '2026-07')).more).toBe(false);
  }, 240_000);
});
