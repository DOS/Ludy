// SPDX-License-Identifier: AGPL-3.0-only
// Link an open bank statement line to an already-posted bank voucher (#8168) on PostgreSQL 17:
// - linkable_vouchers & line_voucher.existingVouchers detection (+-7 day window, same account/direction/amount);
// - duplicate_bank_voucher non-blocking warning in finance.voucher.prepare when bankLineId is set;
// - link / unlink / re-link lifecycle across bank.lines, bank.open_lines, bank.matched, and month_close;
// - pending proposal blocks linking;
// - command + DB trigger refusals (account, direction, amount, >7d window, entity, reversed voucher,
//   already-attached voucher, already-settled line, new voucher on linked line, one-way soft-unlink).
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
  type BankLinkVoucherResult,
  type BankLinkableVouchers,
  type BankLineVoucher,
  type BankLines,
  type BankMatched,
  type BankOpenLines,
  type BankStatementRow,
  type BankUnlinkVoucherResult,
  type Check,
  type MonthClose,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('bank line to existing posted voucher linking (#8168)', () => {
  const dbName = `ludy_test_bank_link_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@bank-link.test`,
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
      { bankAccount, legalEntityId, filename: `${bankAccount}-${rowSeq}.csv`, rows },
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

  async function postBankVoucher(params: {
    type: 'bank_credit' | 'bank_debit';
    date: string;
    cashAccount: string;
    counterAccount: string;
    amount: string;
    description: string;
    legalEntityId?: string;
    bankLineId?: string;
  }): Promise<{ voucherId: string; journalEntryId: string; code: string }> {
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        idempotencyKey: randomUUID(),
        input: {
          type: params.type,
          date: params.date,
          cashAccount: params.cashAccount,
          description: params.description,
          lines: [{ account: params.counterAccount, amount: params.amount }],
          ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
          ...(params.bankLineId ? { bankLineId: params.bankLineId } : {}),
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(req.proposalId);
    const row = await admin(async (c) => {
      const r = await c.query<{ id: string; voucher_type: string; number: number; entry_id: string }>(
        `SELECT v.id, v.voucher_type, v.number, e.id AS entry_id
         FROM ludy_finance.cash_voucher v
         JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_id = v.id AND e.source_type = 'finance.cash_voucher' AND e.reverses_entry_id IS NULL
         WHERE v.org_id = $1 AND v.proposal_id = $2`,
        [o.orgId, req.proposalId],
      );
      return r.rows[0]!;
    });
    const prefix = row.voucher_type === 'bank_credit' ? 'BC' : 'BN';
    return {
      voucherId: row.id,
      journalEntryId: row.entry_id,
      code: `${prefix}${String(row.number).padStart(5, '0')}`,
    };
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
    const created = await createOrg(rt, asUser(owner), 'Bank Link Test Co', randomUUID());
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

  it('links, unlinks, re-links, keeps all readers consistent, and warns before duplicate voucher', async () => {
    const voucher = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-12',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '5000000',
      description: 'Thuê văn phòng tháng 10',
      legalEntityId: entityA,
    });

    const ids = await importRows('1121.VCB', entityA, [
      makeRow('2026-10-15', '', '5000000', 'REF-LINK-1', 'CK tien thue van phong T10'),
    ]);
    const lineId = ids['REF-LINK-1']!;

    // 1. Linkable vouchers query & line_voucher.existingVouchers both find the posted voucher.
    const linkable = await rt.query<BankLinkableVouchers>(
      'finance.bank.linkable_vouchers',
      { bankLineId: lineId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(linkable.vouchers).toHaveLength(1);
    expect(linkable.vouchers[0]?.id).toBe(voucher.voucherId);
    expect(linkable.vouchers[0]?.daysApart).toBe(3);

    const lineVoucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: lineId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(lineVoucher.existingVouchers?.map((v) => v.id)).toEqual([voucher.voucherId]);

    // 2. Preparing a voucher from this line emits a non-blocking duplicate_bank_voucher warning.
    const prepared = await rt.execute<{ payload: { checks?: Check[] } }>(
      'finance.voucher.prepare',
      {
        type: 'bank_debit',
        date: '2026-10-15',
        cashAccount: '1121.VCB',
        description: 'CK tien thue van phong T10',
        lines: [{ account: '6422', amount: '5000000' }],
        bankLineId: lineId,
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const dupCheck = prepared.payload.checks?.find((c) => c.id === 'duplicate_bank_voucher');
    expect(dupCheck?.status).toBe('warn');
    expect(dupCheck?.message).toContain(voucher.code);

    // 3. Link the line to the existing voucher.
    const linked = await rt.execute<BankLinkVoucherResult>(
      'finance.bank.link_voucher',
      { bankLineId: lineId, voucherId: voucher.voucherId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(linked.bankLineId).toBe(lineId);
    expect(linked.voucherId).toBe(voucher.voucherId);
    expect(linked.code).toBe(voucher.code);

    // 4. All readers reflect the linked state consistently.
    const linesAfter = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const lineView = linesAfter.lines.find((l) => l.id === lineId);
    expect(lineView?.state).toEqual({
      status: 'matched',
      voucherId: voucher.voucherId,
      code: voucher.code,
      linkId: linked.linkId,
    });

    const openLinesAfter = await rt.query<BankOpenLines>(
      'finance.bank.open_lines',
      { legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(openLinesAfter.accounts.find((a) => a.bankAccount === '1121.VCB')?.open ?? 0).toBe(0);

    const matchedAfter = await rt.query<BankMatched>(
      'finance.bank.matched',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const matchedItem = matchedAfter.items.find((i) => i.line.id === lineId);
    expect(matchedItem?.voucher.id).toBe(voucher.voucherId);
    expect(matchedItem?.linkId).toBe(linked.linkId);

    const monthCloseAfter = await rt.query<MonthClose>(
      'finance.month_close',
      { month: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(monthCloseAfter.items.find((i) => i.key === 'bank')?.count ?? 0).toBe(0);

    // 5. Creating a new voucher for the linked line is refused (command + DB trigger).
    await expect(
      rt.execute(
        'finance.voucher.prepare',
        {
          type: 'bank_debit',
          date: '2026-10-15',
          cashAccount: '1121.VCB',
          description: 'Duplicate attempt',
          lines: [{ account: '6422', amount: '5000000' }],
          bankLineId: lineId,
        },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MATCHED' });

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, bank_line_id)
           VALUES ($1, $2, 'bank_debit', 99999, '2026-10-15', '1121.VCB', 'Direct DB duplicate', 5000000, $3)`,
          [o.orgId, entityA, lineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // 6. Unlink restores the line to open everywhere.
    const unlinked = await rt.execute<BankUnlinkVoucherResult>(
      'finance.bank.unlink_voucher',
      { linkId: linked.linkId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(unlinked.linkId).toBe(linked.linkId);

    const openLinesReopened = await rt.query<BankOpenLines>(
      'finance.bank.open_lines',
      { legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(openLinesReopened.accounts.find((a) => a.bankAccount === '1121.VCB')?.open).toBe(1);

    // 7. One-way soft-unlink DB trigger refuses modifying an already-unlinked row.
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_finance.bank_line_voucher_link SET unlinked_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
          [o.orgId, linked.linkId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 8. Re-linking the same pair succeeds with a new linkId, and unlinking by bankLineId works too.
    const relinked = await rt.execute<BankLinkVoucherResult>(
      'finance.bank.link_voucher',
      { bankLineId: lineId, voucherId: voucher.voucherId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(relinked.linkId).not.toBe(linked.linkId);

    const unlinkedByLine = await rt.execute<BankUnlinkVoucherResult>(
      'finance.bank.unlink_voucher',
      { bankLineId: lineId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(unlinkedByLine.linkId).toBe(relinked.linkId);
  });

  it('refuses mismatched, out-of-window, reversed, attached, cross-entity, and proposed lines at command and DB level', async () => {
    const vWrongAccount = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.TCB',
      counterAccount: '6422',
      amount: '2000000',
      description: 'Wrong bank account',
      legalEntityId: entityA,
    });
    const vWrongDirection = await postBankVoucher({
      type: 'bank_credit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '5111',
      amount: '2000000',
      description: 'Wrong direction',
      legalEntityId: entityA,
    });
    const vWrongAmount = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2500000',
      description: 'Wrong amount',
      legalEntityId: entityA,
    });
    const vOutOfWindow = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-06',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2000000',
      description: '9 days apart',
      legalEntityId: entityA,
    });
    const vOtherEntity = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2000000',
      description: 'Other entity',
      legalEntityId: entityB,
    });
    const vReversed = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2000000',
      description: 'Will be reversed',
      legalEntityId: entityA,
    });
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        idempotencyKey: randomUUID(),
        input: { entryId: vReversed.journalEntryId, entryDate: '2026-10-16', reason: 'Test reversal' },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(revReq.proposalId);

    const vValid = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2000000',
      description: 'Valid voucher for proposed/settled checks',
      legalEntityId: entityA,
    });

    const ids = await importRows('1121.VCB', entityA, [
      makeRow('2026-10-15', '', '2000000', 'REF-GUARD-1', 'Guard test line 1'),
      makeRow('2026-10-15', '', '2000000', 'REF-GUARD-2', 'Guard test line 2 (will be settled)'),
      makeRow('2026-10-15', '', '2000000', 'REF-GUARD-3', 'Guard test line 3 (will be proposed)'),
    ]);
    const line1 = ids['REF-GUARD-1']!;
    const line2 = ids['REF-GUARD-2']!;
    const line3 = ids['REF-GUARD-3']!;

    // Settle line2 directly via cash_voucher.bank_line_id.
    const vAttached = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-15',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '2000000',
      description: 'Directly settled line2',
      legalEntityId: entityA,
      bankLineId: line2,
    });

    // Put a pending proposal on line3.
    await rt.execute(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        idempotencyKey: randomUUID(),
        input: {
          type: 'bank_debit',
          date: '2026-10-15',
          cashAccount: '1121.VCB',
          description: 'Pending proposal on line3',
          lines: [{ account: '6422', amount: '2000000' }],
          bankLineId: line3,
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Command refusals.
    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vWrongAccount.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MISMATCH' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vWrongDirection.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MISMATCH' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vWrongAmount.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MISMATCH' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vOutOfWindow.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MISMATCH' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vOtherEntity.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'VOUCHER_NOT_FOUND' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vReversed.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'VOUCHER_REVERSED' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line1, voucherId: vAttached.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'VOUCHER_ALREADY_ATTACHED' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line2, voucherId: vValid.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MATCHED' });

    await expect(
      rt.execute('finance.bank.link_voucher', { bankLineId: line3, voucherId: vValid.voucherId }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED' });

    // Direct DB trigger refusals.
    for (const [targetLine, targetVoucher, expectedCode] of [
      [line1, vWrongAccount.voucherId, '23514'],
      [line1, vWrongDirection.voucherId, '23514'],
      [line1, vWrongAmount.voucherId, '23514'],
      [line1, vOutOfWindow.voucherId, '23514'],
      [line1, vOtherEntity.voucherId, '23514'],
      [line1, vReversed.voucherId, '23514'],
      [line1, vAttached.voucherId, '23514'],
      [line2, vValid.voucherId, '23505'],
    ] as const) {
      await expect(
        admin((c) =>
          c.query(
            `INSERT INTO ludy_finance.bank_line_voucher_link (org_id, bank_line_id, voucher_id, linked_by)
             VALUES ($1, $2, $3, $4)`,
            [o.orgId, targetLine, targetVoucher, o.member],
          ),
        ),
      ).rejects.toMatchObject({ code: expectedCode });
    }
  });

  it('allows linking a bank line to a replacement voucher after its previously linked voucher is reversed', async () => {
    const v1 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-18',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '3000000',
      description: 'Original voucher before reversal',
      legalEntityId: entityA,
    });
    const v2 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-18',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '3000000',
      description: 'Replacement voucher after reversal',
      legalEntityId: entityA,
    });

    const ids = await importRows('1121.VCB', entityA, [
      makeRow('2026-10-18', '', '3000000', 'REF-REV-RELINK-1', 'Payment to relink after reversal'),
    ]);
    const lineId = ids['REF-REV-RELINK-1']!;

    const firstLink = await rt.execute<BankLinkVoucherResult>(
      'finance.bank.link_voucher',
      { bankLineId: lineId, voucherId: v1.voucherId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(firstLink.voucherId).toBe(v1.voucherId);

    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        idempotencyKey: randomUUID(),
        input: { entryId: v1.journalEntryId, entryDate: '2026-10-19', reason: 'Reverse linked voucher' },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(revReq.proposalId);

    // Line reopens automatically when its linked voucher is reversed, and linking to v2 succeeds cleanly.
    const secondLink = await rt.execute<BankLinkVoucherResult>(
      'finance.bank.link_voucher',
      { bankLineId: lineId, voucherId: v2.voucherId },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(secondLink.voucherId).toBe(v2.voucherId);
    expect(secondLink.linkId).not.toBe(firstLink.linkId);

    const linesAfter = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(linesAfter.lines.find((l) => l.id === lineId)?.state).toEqual({
      status: 'matched',
      voucherId: v2.voucherId,
      code: v2.code,
      linkId: secondLink.linkId,
    });
  });

  it('enforces exact +-7 day sargable window boundaries and installs composite indexes (#8360)', async () => {
    const idxRows = await admin(async (c) => {
      const r = await c.query<{ indexname: string; indisvalid: boolean }>(
        `SELECT ci.relname AS indexname, i.indisvalid
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class ci ON ci.oid = i.indexrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = ci.relnamespace
         WHERE n.nspname = 'ludy_finance'
           AND ci.relname IN ('cash_voucher_unlinked_bank_match_idx', 'bank_line_entity_date_idx')
         ORDER BY ci.relname`,
      );
      return r.rows;
    });
    expect(idxRows).toEqual([
      { indexname: 'bank_line_entity_date_idx', indisvalid: true },
      { indexname: 'cash_voucher_unlinked_bank_match_idx', indisvalid: true },
    ]);

    // Bank line on 2026-10-15: -7d (2026-10-08) and +7d (2026-10-22) match; -8d (2026-10-07) and +8d (2026-10-23) do not.
    const vMinus8 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-07',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '7123456',
      description: '8 days before line',
      legalEntityId: entityA,
    });
    const vMinus7 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-08',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '7123456',
      description: '7 days before line',
      legalEntityId: entityA,
    });
    const vPlus7 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-22',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '7123456',
      description: '7 days after line',
      legalEntityId: entityA,
    });
    const vPlus8 = await postBankVoucher({
      type: 'bank_debit',
      date: '2026-10-23',
      cashAccount: '1121.VCB',
      counterAccount: '6422',
      amount: '7123456',
      description: '8 days after line',
      legalEntityId: entityA,
    });

    const ids = await importRows('1121.VCB', entityA, [
      makeRow('2026-10-15', '', '7123456', 'REF-BOUNDARY-1', 'Exact 7 day window boundary check'),
    ]);
    const lineId = ids['REF-BOUNDARY-1']!;

    const linkable = await rt.query<BankLinkableVouchers>(
      'finance.bank.linkable_vouchers',
      { bankLineId: lineId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(linkable.vouchers.map((v) => v.id)).toEqual([vMinus7.voucherId, vPlus7.voucherId]);
    expect(linkable.vouchers.map((v) => v.daysApart)).toEqual([7, 7]);
    expect(linkable.vouchers.map((v) => v.id)).not.toContain(vMinus8.voucherId);
    expect(linkable.vouchers.map((v) => v.id)).not.toContain(vPlus8.voucherId);

    const prepared = await rt.execute<{ payload: { checks?: Check[] } }>(
      'finance.voucher.prepare',
      {
        type: 'bank_debit',
        date: '2026-10-15',
        cashAccount: '1121.VCB',
        description: 'Boundary duplicate check',
        lines: [{ account: '6422', amount: '7123456' }],
        bankLineId: lineId,
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const dupCheck = prepared.payload.checks?.find((c) => c.id === 'duplicate_bank_voucher');
    expect(dupCheck?.status).toBe('warn');
    expect(dupCheck?.message).toContain(vMinus7.code);
    expect(dupCheck?.message).toContain(vPlus7.code);
    expect(dupCheck?.message).not.toContain(vMinus8.code);
    expect(dupCheck?.message).not.toContain(vPlus8.code);

    // Exercise batched linesWithLinkableVouchers query via finance.bank.match_groups.
    const groups = await rt.query<{ clean: unknown[]; look: unknown[]; more: boolean }>(
      'finance.bank.match_groups',
      { bankAccount: '1121.VCB', period: '2026-10', legalEntityId: entityA },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(Array.isArray(groups.clean)).toBe(true);
    expect(Array.isArray(groups.look)).toBe(true);
  });
});
