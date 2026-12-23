// SPDX-License-Identifier: AGPL-3.0-only
// Internal bank-to-bank transfers and cash deposit/withdrawal (111 <-> 112) on PostgreSQL 17 (#6764):
// - pair detection (exact amount, opposite sign, <= 2 days apart, two different bank accounts of the same entity);
// - cash deposit and cash withdrawal hints (111 <-> 112, single line);
// - one voucher settling BOTH statement lines (both lines become proposed, then matched with the same voucher code);
// - double-settlement of either line refused (both at proposal time and at DB trigger level);
// - reversal of the voucher reopens BOTH lines;
// - cross-entity isolation (lines of another legal entity are never paired or settled together);
// - month-close `bank` item count drops to 0 when paired internal transfer settles both lines and rises again on reversal.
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
  type BankInternalTransferMatches,
  type BankLines,
  type BankLineVoucher,
  type BankMatched,
  type BankStatementRow,
  type MonthClose,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('internal bank transfers and cash 111 <-> 112 (#6764)', () => {
  const dbName = `ludy_test_bank_internal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@internal-transfer.test`,
      name: null,
    });

  let rowSeq = 1;
  const makeRow = (date: string, moneyIn: string, moneyOut: string, reference: string, description: string): BankStatementRow => ({
    rowNo: rowSeq++,
    date,
    description,
    moneyIn: moneyIn ? normalizeStatementAmount(moneyIn) : '',
    moneyOut: moneyOut ? normalizeStatementAmount(moneyOut) : '',
    balance: '',
    reference,
  });

  async function importRows(bankAccount: string, legalEntityId: string, rows: BankStatementRow[]): Promise<Record<string, string>> {
    await rt.execute(
      'finance.bank.import',
      { bankAccount, legalEntityId, filename: `${bankAccount}.csv`, rows },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const result = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount, period: '2026-10', legalEntityId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    return Object.fromEntries(result.lines.filter((l) => l.reference).map((l) => [l.reference as string, l.id]));
  }

  async function approveProposal(proposalId: string): Promise<void> {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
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
    const created = await createOrg(rt, asUser(owner), 'Internal Transfer Test Co', randomUUID());
    o = { orgId: created.orgId, owner, member };

    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, member]);
      entityA = (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [o.orgId])).rows[0]?.id as string;
      entityB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
          [o.orgId, owner],
        )
      ).rows[0]?.id as string;
    });

    await rt.execute(
      'finance.account.create',
      { parentCode: '1121', code: '1121.VCB', name: 'Vietcombank VND' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'finance.account.create',
      { parentCode: '1121', code: '1121.TCB', name: 'Techcombank VND' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('detects internal transfer pairs and 111 <-> 112 cash hints, settles both lines with one voucher, blocks double-settle, reaches 0 on month-close, and reopens both on reversal', async () => {
    const vcb = await importRows('1121.VCB', entityA, [
      makeRow('2026-10-05', '', '50000000', 'VCB-OUT-50M', 'Chuyen khoan sang TCB'),
      makeRow('2026-10-10', '', '10000000', 'VCB-ATM-10M', 'Rut tien mat ve quy cong ty'),
      makeRow('2026-10-12', '5000000', '', 'VCB-DEP-5M', 'Nop tien mat vao tai khoan'),
    ]);
    const tcb = await importRows('1121.TCB', entityA, [
      makeRow('2026-10-06', '50000000', '', 'TCB-IN-50M', 'Nhan chuyen khoan tu VCB'),
    ]);
    // Another legal entity has an identical opposite-sign line on TCB; must NEVER be paired with entityA.
    const tcbEntityB = await importRows('1121.TCB', entityB, [
      makeRow('2026-10-05', '50000000', '', 'ENTB-IN-50M', 'Nhan chuyen khoan entity B'),
    ]);

    const vcbOutId = vcb['VCB-OUT-50M']!;
    const vcbWithdrawId = vcb['VCB-ATM-10M']!;
    const vcbDepositId = vcb['VCB-DEP-5M']!;
    const tcbInId = tcb['TCB-IN-50M']!;
    const entityBInId = tcbEntityB['ENTB-IN-50M']!;

    // 1. Batched detector finds the exact pair (entityA only) and both cash transfer hints.
    const batched = await rt.query<BankInternalTransferMatches>(
      'finance.bank.internal_transfer_matches',
      { bankLineIds: [vcbOutId, vcbWithdrawId, vcbDepositId, tcbInId] },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const byId = new Map(batched.matches.map((m) => [m.bankLineId, m]));
    expect(byId.get(vcbOutId)?.pairs).toHaveLength(1);
    expect(byId.get(vcbOutId)?.pairs[0]).toMatchObject({
      kind: 'bank_to_bank',
      counterBankLineId: tcbInId,
      counterBankAccount: '1121.TCB',
      counterDate: '2026-10-06',
      amount: '50000000',
      daysApart: 1,
    });
    expect(byId.get(tcbInId)?.pairs).toHaveLength(1);
    expect(byId.get(tcbInId)?.pairs[0]?.counterBankLineId).toBe(vcbOutId);

    expect(byId.get(vcbWithdrawId)?.cashTransfer).toMatchObject({
      kind: 'cash_withdrawal',
      counterAccount: '1111',
      amount: '10000000',
    });
    expect(byId.get(vcbDepositId)?.cashTransfer).toMatchObject({
      kind: 'cash_deposit',
      counterAccount: '1111',
      amount: '5000000',
    });

    // line_voucher also attaches the internal transfer match.
    const lineVoucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: vcbOutId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(lineVoucher.internalTransfer?.pairs[0]?.counterBankLineId).toBe(tcbInId);

    // 2. Cross-entity pairing is refused at prepare time.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.voucher.record',
          input: {
            type: 'bank_debit',
            date: '2026-10-05',
            cashAccount: '1121.VCB',
            partyId: null,
            description: 'Chuyển khoản giữa hai tài khoản của mình',
            lines: [{ account: '1121.TCB', amount: '50000000' }],
            bankLineId: vcbOutId,
            counterBankLineId: entityBInId,
          },
        },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND', status: 422 });

    // 3. Request ONE voucher settling BOTH VCB-OUT-50M and TCB-IN-50M.
    const transferProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2026-10-05',
          cashAccount: '1121.VCB',
          partyId: null,
          description: 'Chuyển khoản giữa hai tài khoản của mình',
          lines: [{ account: '1121.TCB', amount: '50000000' }],
          bankLineId: vcbOutId,
          counterBankLineId: tcbInId,
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Both lines are now 'proposed' and neither can be proposed a second time.
    const vcbWhileProposed = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const tcbWhileProposed = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.TCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(vcbWhileProposed.lines.find((l) => l.id === vcbOutId)?.state).toEqual({
      status: 'proposed',
      proposalId: transferProposal.proposalId,
    });
    expect(tcbWhileProposed.lines.find((l) => l.id === tcbInId)?.state).toEqual({
      status: 'proposed',
      proposalId: transferProposal.proposalId,
    });

    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.voucher.record',
          input: {
            type: 'bank_credit',
            date: '2026-10-06',
            cashAccount: '1121.TCB',
            partyId: null,
            description: 'Duplicate attempt on counter line',
            lines: [{ account: '1121.VCB', amount: '50000000' }],
            bankLineId: tcbInId,
          },
        },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED', status: 409 });

    // 4. Approve the single internal transfer proposal.
    await approveProposal(transferProposal.proposalId);

    // Both lines are now 'matched' by the SAME voucher code.
    const vcbMatched = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const tcbMatched = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.TCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const vcbState = vcbMatched.lines.find((l) => l.id === vcbOutId)?.state;
    const tcbState = tcbMatched.lines.find((l) => l.id === tcbInId)?.state;
    expect(vcbState?.status).toBe('matched');
    expect(tcbState).toEqual(vcbState);

    // Both lines appear in finance.bank.matched for their respective accounts.
    const matchedList = await rt.query<BankMatched>(
      'finance.bank.matched',
      { period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(matchedList.items.map((item) => item.line.id).sort()).toEqual([vcbOutId, tcbInId].sort());
    const transferJournalEntryId = matchedList.items[0]!.voucher.journalEntryId;

    // 5. Double-settle of EITHER line is refused (409 BANK_LINE_MATCHED).
    for (const [lineId, type, date, cashAccount, counterAcc] of [
      [vcbOutId, 'bank_debit', '2026-10-05', '1121.VCB', '1121.TCB'],
      [tcbInId, 'bank_credit', '2026-10-06', '1121.TCB', '1121.VCB'],
    ] as const) {
      await expect(
        rt.execute(
          'kernel.proposal.request',
          {
            command: 'finance.voucher.record',
            input: {
              type,
              date,
              cashAccount,
              partyId: null,
              description: 'Double settle check',
              lines: [{ account: counterAcc, amount: '50000000' }],
              bankLineId: lineId,
            },
          },
          { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'BANK_LINE_MATCHED', status: 409 });
    }

    // 6. Settle the two cash transfer lines (1111 <-> 1121.VCB) so month-close bank count drops to 0.
    const withdrawProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2026-10-10',
          cashAccount: '1121.VCB',
          partyId: null,
          description: 'Rút tiền gửi ngân hàng về quỹ tiền mặt',
          lines: [{ account: '1111', amount: '10000000' }],
          bankLineId: vcbWithdrawId,
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(withdrawProposal.proposalId);

    const depositProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_credit',
          date: '2026-10-12',
          cashAccount: '1121.VCB',
          partyId: null,
          description: 'Nộp tiền mặt vào tài khoản ngân hàng',
          lines: [{ account: '1111', amount: '5000000' }],
          bankLineId: vcbDepositId,
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(depositProposal.proposalId);

    const closeZero = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(closeZero.items.find((i) => i.key === 'bank')?.count).toBe(0);

    // 7. Reverse the internal transfer voucher -> BOTH statement lines reopen and month-close bank count becomes 2.
    const reverseProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: transferJournalEntryId, entryDate: '2026-10-15', reason: 'Đảo bút toán chuyển khoản nội bộ' },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(reverseProposal.proposalId);

    const vcbReopened = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const tcbReopened = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.TCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(vcbReopened.lines.find((l) => l.id === vcbOutId)?.state).toEqual({ status: 'open' });
    expect(tcbReopened.lines.find((l) => l.id === tcbInId)?.state).toEqual({ status: 'open' });

    const closeAfterReversal = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(closeAfterReversal.items.find((i) => i.key === 'bank')?.count).toBe(2);
  });

  it('resolves cash account 1000 for cash deposit lines on 1010 under international regimes (US GAAP)', async () => {
    const intlOwner = await person('intl-owner');
    const created = await createOrg(rt, asUser(intlOwner), 'Global Cash Transfer Co', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const intlEntity = await admin(
      async (c) =>
        (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [created.orgId])).rows[0]
          ?.id as string,
    );
    // Before configuring an international standard, importing into Vietnam 1121 is rejected so configure_global_books cannot be stranded,
    // while read-only finance.bank.lines still succeeds for any legacy 1121 rows.
    await expect(
      rt.execute(
        'finance.bank.import',
        {
          bankAccount: '1121',
          legalEntityId: intlEntity,
          filename: '1121.csv',
          rows: [makeRow('2026-10-12', '250', '', 'US-1121-BLOCK', 'Cash deposit at branch')],
        },
        { actor: asUser(intlOwner), orgId: created.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_A_BANK_ACCOUNT', status: 422 });
    const legacyRead = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121', period: '2026-10', legalEntityId: intlEntity },
      { actor: asUser(intlOwner), orgId: created.orgId },
    );
    expect(legacyRead.lines).toEqual([]);
    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: intlEntity, regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asMfa(intlOwner), orgId: created.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'finance.bank.import',
      {
        bankAccount: '1010',
        legalEntityId: intlEntity,
        filename: '1010.csv',
        rows: [makeRow('2026-10-12', '250', '', 'US-DEP-250', 'Cash deposit at branch')],
      },
      { actor: asUser(intlOwner), orgId: created.orgId, idempotencyKey: randomUUID() },
    );
    const lines = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1010', period: '2026-10', legalEntityId: intlEntity },
      { actor: asUser(intlOwner), orgId: created.orgId },
    );
    const depositLine = lines.lines.find((l) => l.reference === 'US-DEP-250');
    expect(depositLine).toBeDefined();

    const matches = await rt.query<BankInternalTransferMatches>(
      'finance.bank.internal_transfer_matches',
      { bankLineIds: [depositLine!.id] },
      { actor: asUser(intlOwner), orgId: created.orgId },
    );
    expect(matches.matches[0]?.cashTransfer).toMatchObject({
      kind: 'cash_deposit',
      counterAccount: '1000',
      amount: '250',
    });
  });
});
