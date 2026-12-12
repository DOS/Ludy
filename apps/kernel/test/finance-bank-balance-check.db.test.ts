// SPDX-License-Identifier: AGPL-3.0-only
// Bank ledger vs statement balance check at month end on PostgreSQL 17 (#6771):
// - matching balance (last statement running_balance on or before month end == ledger 112* balance at that date);
// - mismatch from hand-typed 112 voucher without linked bank_line_id -> likelyCause 'manual_voucher' + month-close sub-line;
// - mismatch from duplicate imported lines (same date & amount, different references) -> likelyCause 'duplicate_import';
// - mismatch from missing statement page / gap in running balance chain -> likelyCause 'missing_statement_page';
// - skip account when statement lines up to that month have no running_balance;
// - legal entity isolation (entity A's mismatch never leaks into entity B's balance_check or month_close).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  normalizeStatementAmount,
  type BankBalanceCheck,
  type BankLines,
  type BankStatementRow,
  type MonthClose,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('bank ledger vs statement balance check (#6771)', () => {
  const dbName = `ludy_test_bank_bal_check_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let entityA = '';
  let entityB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
      email: `${name}-${randomUUID().slice(0, 8)}@bank-bal-check.test`,
      name: null,
    });

  let rowSeq = 1;
  const makeRow = (
    date: string,
    moneyIn: string,
    moneyOut: string,
    balance: string,
    reference: string,
    description: string,
  ): BankStatementRow => ({
    rowNo: rowSeq++,
    date,
    description,
    moneyIn: moneyIn ? normalizeStatementAmount(moneyIn) : '',
    moneyOut: moneyOut ? normalizeStatementAmount(moneyOut) : '',
    balance: balance ? normalizeStatementAmount(balance) : '',
    reference,
  });

  async function importRows(
    bankAccount: string,
    legalEntityId: string,
    period: string,
    rows: BankStatementRow[],
  ): Promise<Record<string, string>> {
    await rt.execute(
      'finance.bank.import',
      { bankAccount, legalEntityId, filename: `${bankAccount}.csv`, rows },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const result = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount, period, legalEntityId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    return Object.fromEntries(result.lines.filter((l) => l.reference).map((l) => [l.reference as string, l.id]));
  }

  async function approveProposal(proposalId: string): Promise<void> {
    const detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  }

  async function postBankVoucher(input: {
    type: 'bank_credit' | 'bank_debit';
    date: string;
    cashAccount: string;
    counterAccount: string;
    amount: string;
    description: string;
    legalEntityId?: string;
    bankLineId?: string;
  }): Promise<void> {
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: input.type,
          date: input.date,
          cashAccount: input.cashAccount,
          partyId: null,
          description: input.description,
          lines: [{ account: input.counterAccount, amount: input.amount }],
          ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
          ...(input.bankLineId ? { bankLineId: input.bankLineId } : {}),
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(req.proposalId);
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const owner = await person('owner');
    const member = await person('member');
    const created = await createOrg(rt, asUser(owner), 'Bank Balance Check Test Co', randomUUID());
    o = { orgId: created.orgId, owner, member };

    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        o.orgId,
        member,
      ]);
      entityA = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
          [o.orgId],
        )
      ).rows[0]?.id as string;
      entityB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
          [o.orgId, owner],
        )
      ).rows[0]?.id as string;
    });

    for (const [code, name] of [
      ['1121.VCB', 'Vietcombank VND'],
      ['1121.TCB', 'Techcombank VND'],
      ['1121.ACB', 'ACB VND'],
      ['1121.BIDV', 'BIDV VND'],
    ] as const) {
      await rt.execute(
        'finance.account.create',
        { parentCode: '1121', code, name },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('compares ledger vs statement balance, diagnoses manual voucher, duplicate import, and missing page, skips accounts without running_balance, and isolates legal entities', async () => {
    // 1. Account 1121.BIDV has statement lines with NO running_balance -> must be skipped completely.
    await importRows('1121.BIDV', entityA, '2026-10', [
      makeRow('2026-10-05', '10000000', '', '', 'BIDV-NOBAL-1', 'Thu tien khong co so du'),
    ]);

    // 2. Account 1121.VCB: statement lines with running_balance, and linked voucher matches exactly.
    const vcb = await importRows('1121.VCB', entityA, '2026-10', [
      makeRow('2026-10-10', '20000000', '', '20000000', 'VCB-IN-20M', 'Thu khach hang A'),
    ]);
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-10',
      cashAccount: '1121.VCB',
      counterAccount: '511',
      amount: '20000000',
      description: 'Thu khach hang A',
      legalEntityId: entityA,
      bankLineId: vcb['VCB-IN-20M']!,
    });

    const initialCheck = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    // BIDV skipped; VCB matches exactly.
    expect(initialCheck.accounts.map((a) => a.bankAccount)).toEqual(['1121.VCB']);
    expect(initialCheck.accounts[0]).toMatchObject({
      bankAccount: '1121.VCB',
      asOfDate: '2026-10-10',
      statementBalance: '20000000',
      ledgerBalance: '20000000',
      difference: '0',
      matched: true,
      likelyCause: null,
    });

    const initialClose = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(initialClose.items.find((i) => i.key === 'bank')?.bankBalanceMismatch).toBeUndefined();

    // 3. Hand-typed voucher on 1121.VCB without bankLineId -> ledger = 25,000,000 vs statement = 20,000,000.
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '511',
      amount: '5000000',
      description: 'Phieu nhap tay khong gan dong sao ke',
      legalEntityId: entityA,
    });
    // Also add a statement line on 2026-10-20 with running_balance = 20,000,000? No, keep asOfDate = 2026-10-10?
    // Wait: voucher dated 2026-10-15 is AFTER 2026-10-10! So let's test that a voucher on 2026-10-10 affects asOfDate 2026-10-10!
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-10',
      cashAccount: '1121.VCB',
      counterAccount: '511',
      amount: '3000000',
      description: 'Phieu nhap tay ngay 10/10',
      legalEntityId: entityA,
    });

    const manualCheck = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-10', bankAccount: '1121.VCB', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(manualCheck.accounts).toHaveLength(1);
    expect(manualCheck.accounts[0]).toMatchObject({
      bankAccount: '1121.VCB',
      asOfDate: '2026-10-10',
      statementBalance: '20000000',
      ledgerBalance: '23000000',
      difference: '3000000',
      matched: false,
      likelyCause: 'manual_voucher',
      manualVoucherCount: 1,
    });

    // Month-close bank item must expose bankBalanceMismatch for entityA, NOT for entityB.
    const closeA = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(closeA.items.find((i) => i.key === 'bank')?.bankBalanceMismatch).toEqual({
      count: 1,
      difference: '3000000',
    });

    const checkB = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-10', legalEntityId: entityB },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(checkB.accounts).toEqual([]);
    const closeB = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityB },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(closeB.items.find((i) => i.key === 'bank')?.bankBalanceMismatch).toBeUndefined();

    // 4. Account 1121.TCB: duplicate imported lines (same date & amount, different references) -> likelyCause 'duplicate_import'.
    const tcb = await importRows('1121.TCB', entityA, '2026-10', [
      makeRow('2026-10-08', '10000000', '', '10000000', 'TCB-REF-A', 'Thu tien dot 1'),
    ]);
    await importRows('1121.TCB', entityA, '2026-10', [
      makeRow('2026-10-08', '10000000', '', '10000000', 'TCB-REF-B', 'Thu tien dot 1 (file 2)'),
    ]);
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-08',
      cashAccount: '1121.TCB',
      counterAccount: '511',
      amount: '10000000',
      description: 'Thu tien dot 1',
      legalEntityId: entityA,
      bankLineId: tcb['TCB-REF-A']!,
    });
    // Also book the duplicate line so ledger = 20,000,000 while statement = 10,000,000!
    const tcbLines = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.TCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const tcbDupId = tcbLines.lines.find((l) => l.reference === 'TCB-REF-B')?.id as string;
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-08',
      cashAccount: '1121.TCB',
      counterAccount: '511',
      amount: '10000000',
      description: 'Thu tien dot 1 (trung)',
      legalEntityId: entityA,
      bankLineId: tcbDupId,
    });

    const dupCheck = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-10', bankAccount: '1121.TCB', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(dupCheck.accounts[0]).toMatchObject({
      bankAccount: '1121.TCB',
      statementBalance: '10000000',
      ledgerBalance: '20000000',
      difference: '10000000',
      matched: false,
      likelyCause: 'duplicate_import',
      duplicateLineCount: 1,
    });

    // 5. Account 1121.ACB: gap in running balance chain (missing statement page) -> likelyCause 'missing_statement_page'.
    const acb = await importRows('1121.ACB', entityA, '2026-10', [
      makeRow('2026-10-01', '5000000', '', '5000000', 'ACB-1', 'Thu ngay 1'),
      // Missing 2,000,000 line between Oct 1 and Oct 20: running balance jumps from 5,000,000 to 8,000,000 on +1,000,000!
      makeRow('2026-10-20', '1000000', '', '8000000', 'ACB-2', 'Thu ngay 20'),
    ]);
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-01',
      cashAccount: '1121.ACB',
      counterAccount: '511',
      amount: '5000000',
      description: 'Thu ngay 1',
      legalEntityId: entityA,
      bankLineId: acb['ACB-1']!,
    });
    await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-20',
      cashAccount: '1121.ACB',
      counterAccount: '511',
      amount: '1000000',
      description: 'Thu ngay 20',
      legalEntityId: entityA,
      bankLineId: acb['ACB-2']!,
    });

    const gapCheck = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-10', bankAccount: '1121.ACB', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(gapCheck.accounts[0]).toMatchObject({
      bankAccount: '1121.ACB',
      asOfDate: '2026-10-20',
      statementBalance: '8000000',
      ledgerBalance: '6000000',
      difference: '-2000000',
      matched: false,
      likelyCause: 'missing_statement_page',
      balanceBreakCount: 1,
    });

    // Month-close now aggregates all 3 mismatched accounts: |3,000,000| + |10,000,000| + |-2,000,000| = 15,000,000.
    const closeAll = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(closeAll.items.find((i) => i.key === 'bank')?.bankBalanceMismatch).toEqual({
      count: 3,
      difference: '15000000',
    });
  });

  it('excludes manual bank vouchers with an active bank_line_voucher_link only on the linked bank account (#8355)', async () => {
    const bidv = await importRows('1121.BIDV', entityB, '2026-11', [
      makeRow('2026-11-05', '', '7000000', '3000000', 'BIDV-B1', 'Chuyen noi bo sang ACB'),
      // Second line left unbooked so 1121.BIDV is mismatched and diagnose runs countManualVouchersBatch.
      makeRow('2026-11-12', '2000000', '', '5000000', 'BIDV-B2', 'Thu them chua ghi so'),
    ]);
    await importRows('1121.ACB', entityB, '2026-11', [
      // Unlinked statement on 1121.ACB that does not match the 7,000,000 manual transfer debit.
      makeRow('2026-11-05', '1000000', '', '1000000', 'ACB-B1', 'So du khac'),
    ]);

    // Post a manual bank_debit internal-transfer voucher (Cr 1121.BIDV, Dr 1121.ACB, no bankLineId).
    await postBankVoucher({
      type: 'bank_debit',
      date: '2026-11-05',
      cashAccount: '1121.BIDV',
      counterAccount: '1121.ACB',
      amount: '7000000',
      description: 'Chuyen noi bo nhap tay',
      legalEntityId: entityB,
    });

    const voucherId = (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_finance.cash_voucher
           WHERE org_id = $1 AND legal_entity_id = $2 AND cash_account = '1121.BIDV' AND amount = 7000000
           ORDER BY created_at DESC LIMIT 1`,
          [o.orgId, entityB],
        ),
      )
    ).rows[0]?.id as string;
    expect(voucherId).toBeTruthy();

    // Before linking: manual voucher is counted on both 1121.BIDV and 1121.ACB.
    const beforeLink = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-11', legalEntityId: entityB },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(beforeLink.accounts.find((a) => a.bankAccount === '1121.BIDV')).toMatchObject({
      matched: false,
      manualVoucherCount: 1,
    });
    expect(beforeLink.accounts.find((a) => a.bankAccount === '1121.ACB')).toMatchObject({
      matched: false,
      manualVoucherCount: 1,
    });

    // Link via bank_line_voucher_link on 1121.BIDV: excluded on 1121.BIDV, still counted on unlinked 1121.ACB.
    const linked = await rt.execute<{ linkId: string }>(
      'finance.bank.link_voucher',
      { bankLineId: bidv['BIDV-B1']!, voucherId, legalEntityId: entityB },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const whileLinked = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-11', legalEntityId: entityB },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(whileLinked.accounts.find((a) => a.bankAccount === '1121.BIDV')).toMatchObject({
      matched: false,
      manualVoucherCount: 0,
    });
    expect(whileLinked.accounts.find((a) => a.bankAccount === '1121.ACB')).toMatchObject({
      matched: false,
      manualVoucherCount: 1,
    });

    // Unlink (unlinked_at IS NOT NULL): must be counted as a manual voucher on 1121.BIDV again.
    await rt.execute(
      'finance.bank.unlink_voucher',
      { linkId: linked.linkId },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterUnlink = await rt.query<BankBalanceCheck>(
      'finance.bank.balance_check',
      { month: '2026-11', bankAccount: '1121.BIDV', legalEntityId: entityB },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(afterUnlink.accounts[0]).toMatchObject({
      bankAccount: '1121.BIDV',
      matched: false,
      manualVoucherCount: 1,
    });
  });
});
