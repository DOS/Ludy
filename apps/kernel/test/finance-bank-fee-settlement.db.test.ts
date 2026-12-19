// SPDX-License-Identifier: AGPL-3.0-only
// Net-of-Fee Bank Settlement DB tests on PostgreSQL 17 (issue #10432, Wave 6B-1):
// - AR net-of-fee receipt (10,000,000 invoice vs 9,989,000 bank receipt -> Dr 1121 9,989,000 + Dr 6425 11,000 / Cr 131 10,000,000, 0 open AR balance);
// - AP gross-of-fee payment (10,000,000 invoice vs -10,011,000 bank outflow -> Dr 331 10,000,000 + Dr 6425 11,000 / Cr 1121 10,011,000, 0 open AP balance);
// - Deterministic candidate finder (finance.bank.fee_settlement_candidates) + learned fee account suggestion;
// - Tolerance boundary, negative fee, non-VND, period-lock, cross-tenant, and role refusals;
// - Reversal safety (reversing the journal entry restores 131 balance and reopens the bank line);
// - Autonomous Ly proposal helper (finance.bank.fee_settlement_propose + proposeBankFeeSettlementsWithLy) queues human-approved proposals with AI off.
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
  type BankFeeSettlementCandidates,
  type BankFeeSettlementProposeResult,
  type BankLines,
  type BankMatchWithFeeResult,
  type BankStatementRow,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, proposeBankFeeSettlementsWithLy } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('net-of-fee bank settlement on PostgreSQL (#10432)', () => {
  const dbName = `ludy_test_bank_fee_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let other: { orgId: string; owner: string };
  let entity = '';
  let customerA = '';
  let supplierB = '';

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
      email: `${name}-${randomUUID().slice(0, 8)}@bank-fee.test`,
      name: null,
    });

  async function seedInvoice(params: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    direction: 'sale' | 'purchase';
    series: string;
    number: string;
    date: string;
    total: string;
    currency?: string;
  }): Promise<string> {
    return admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const currency = params.currency ?? 'VND';
      const docId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, currency)
           VALUES ($1, $2, $3, $4, $5, $6::date, $7, 0, $7, $8, $9) RETURNING id`,
          [params.orgId, params.legalEntityId, params.partyId, params.series, params.number, params.date, params.total, params.direction, currency],
        )
      ).rows[0]!.id;
      const entryId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2::date, $3, 'finance.purchase_document', $4, $5) RETURNING id`,
          [params.orgId, params.date, params.direction === 'sale' ? 'Ban hang' : 'Mua hang', docId, params.legalEntityId],
        )
      ).rows[0]!.id;
      if (params.direction === 'sale') {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
          [params.orgId, entryId, params.total, params.partyId, params.legalEntityId],
        );
      } else {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3, 0, NULL, $5), ($1, $2, 2, '331', 0, $3, $4, $5)`,
          [params.orgId, entryId, params.total, params.partyId, params.legalEntityId],
        );
      }
      return docId;
    });
  }

  let rowSeq = 1;
  async function importBankLine(params: {
    date: string;
    moneyIn: string;
    moneyOut: string;
    reference: string;
    description: string;
    period?: string;
  }): Promise<string> {
    const row: BankStatementRow = {
      rowNo: rowSeq++,
      date: params.date,
      description: params.description,
      moneyIn: params.moneyIn ? normalizeStatementAmount(params.moneyIn) : '',
      moneyOut: params.moneyOut ? normalizeStatementAmount(params.moneyOut) : '',
      balance: '',
      reference: params.reference,
    };
    await rt.execute(
      'finance.bank.import',
      { bankAccount: '1121', legalEntityId: entity, filename: `fee-${rowSeq}.csv`, rows: [row] },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const lines = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121', period: params.period ?? '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const hit = lines.lines.find((l) => l.reference === params.reference);
    if (!hit) throw new Error(`Bank line ${params.reference} not found`);
    return hit.id;
  }

  async function partyLedgerBalance(partyId: string, prefix: '131' | '331'): Promise<string> {
    const expr = prefix === '131' ? 'coalesce(sum(debit) - sum(credit), 0)' : 'coalesce(sum(credit) - sum(debit), 0)';
    const { rows } = await admin((c) =>
      c.query<{ bal: string }>(
        `SELECT ${expr}::bigint::text AS bal FROM ludy_finance.journal_line
          WHERE org_id = $1 AND legal_entity_id = $2 AND party_id = $3 AND account_code LIKE $4`,
        [o.orgId, entity, partyId, `${prefix}%`],
      ),
    );
    return rows[0]?.bal ?? '0';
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
    const { orgId } = await createOrg(rt, asUser(owner), `FeeOrg ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    o = { orgId, owner, member };
    await admin((c) =>
      c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']),
    );
    entity = (
      await admin((c) =>
        c.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]),
      )
    ).rows[0]!.id;

    // Add 6425 (bank/gateway fees sub-account under 642) so both 6425 and 6422 are active in TT133 books.
    await rt.execute(
      'finance.account.create',
      { code: '6425', name: 'Phi ngan hang va cong thanh toan', parentCode: '642' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    customerA = randomUUID();
    supplierB = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Khach hang VNPay', '0311111111'), ($1, $3, 'Nha cung cap Wire', '0322222222')`,
        [orgId, customerA, supplierB],
      ),
    );

    const otherOwner = await person('other');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner), `OtherOrg ${randomUUID().slice(0, 6)}`);
    other = { orgId: otherOrgId, owner: otherOwner };
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('settles AR 10,000,000 VND invoice against 9,989,000 VND bank receipt (Dr 1121 + Dr 6425 / Cr 131) leaving 0 VND open AR', async () => {
    const docId = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: customerA,
      direction: 'sale',
      series: '1C26TAA',
      number: '00000101',
      date: '2026-10-05',
      total: '10000000',
    });
    const bankLineId = await importBankLine({
      date: '10/10/2026',
      moneyIn: '9.989.000',
      moneyOut: '',
      reference: 'VNPAY-101',
      description: 'VNPAY SETTLEMENT HD 00000101 MST 0311111111',
    });

    // Candidate finder detects this high-confidence net-of-fee match deterministically.
    const found = await rt.query<BankFeeSettlementCandidates>(
      'finance.bank.fee_settlement_candidates',
      { bankAccount: '1121', period: '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const cand = found.candidates.find((c) => c.bankLineId === bankLineId && c.documentId === docId);
    expect(cand).toBeDefined();
    expect(cand?.confidence).toBe('high');
    expect(cand?.feeAmount).toBe('11000');
    expect(cand?.suggestedFeeAccount).toBe('6425');

    // Member (non-manager) is refused by R3 access policy.
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId, documentId: docId, feeAccount: '6425' },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner with fresh MFA posts the balanced 3-line settlement through Runtime.execute().
    const settled = await rt.execute<BankMatchWithFeeResult>(
      'finance.bank.match_with_fee',
      { bankLineId, documentId: docId, feeAccount: '6425' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(settled.direction).toBe('ar_net_of_fee');
    expect(settled.bankAmount).toBe('9989000');
    expect(settled.feeAmount).toBe('11000');
    expect(settled.invoiceOpenAmount).toBe('10000000');
    expect(settled.remainingOpenAmount).toBe('0');
    expect(settled.code).toMatch(/^BC\d{5,}$/);

    // Verify exact journal lines in Postgres.
    const { rows: jLines } = await admin((c) =>
      c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
        `SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit, party_id::text AS party_id
           FROM ludy_finance.journal_line
          WHERE org_id = $1 AND entry_id = $2
          ORDER BY line_no ASC`,
        [o.orgId, settled.journalEntryId],
      ),
    );
    expect(jLines).toEqual([
      { account_code: '1121', debit: '9989000', credit: '0', party_id: null },
      { account_code: '6425', debit: '11000', credit: '0', party_id: null },
      { account_code: '131', debit: '0', credit: '10000000', party_id: customerA },
    ]);

    // Open AR balance on TK 131 is now 0 VND!
    expect(await partyLedgerBalance(customerA, '131')).toBe('0');

    // Bank line is now matched and cannot be matched a second time.
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId, documentId: docId, feeAccount: '6425' },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_MATCHED', status: 409 });

    // Reversal safety: reversing the journal entry restores TK 131 balance and reopens the bank line.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: settled.journalEntryId, entryDate: '2026-10-10', reason: 'Test reversal safety' },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const revDetail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: revReq.proposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: revReq.proposalId, revision: revDetail.revision },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    expect(await partyLedgerBalance(customerA, '131')).toBe('10000000');
    const afterReversal = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121', period: '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(afterReversal.lines.find((l) => l.id === bankLineId)?.state.status).toBe('open');
  });

  it('settles AP 10,000,000 VND invoice against -10,011,000 VND gross bank outflow (Dr 331 + Dr 6425 / Cr 1121) leaving 0 VND open AP', async () => {
    const docId = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: supplierB,
      direction: 'purchase',
      series: '1C26TBB',
      number: '00000202',
      date: '2026-10-06',
      total: '10000000',
    });
    const bankLineId = await importBankLine({
      date: '12/10/2026',
      moneyIn: '',
      moneyOut: '10.011.000',
      reference: 'WIRE-202',
      description: 'CHI THANH TOAN HD 00000202 KEM PHI CHUYEN KHOAN',
    });

    const settled = await rt.execute<BankMatchWithFeeResult>(
      'finance.bank.match_with_fee',
      { bankLineId, documentId: docId, feeAccount: '6425' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(settled.direction).toBe('ap_plus_fee');
    expect(settled.bankAmount).toBe('10011000');
    expect(settled.feeAmount).toBe('11000');
    expect(settled.invoiceOpenAmount).toBe('10000000');
    expect(settled.code).toMatch(/^BN\d{5,}$/);

    const { rows: jLines } = await admin((c) =>
      c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
        `SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit, party_id::text AS party_id
           FROM ludy_finance.journal_line
          WHERE org_id = $1 AND entry_id = $2
          ORDER BY line_no ASC`,
        [o.orgId, settled.journalEntryId],
      ),
    );
    expect(jLines).toEqual([
      { account_code: '331', debit: '10000000', credit: '0', party_id: supplierB },
      { account_code: '6425', debit: '11000', credit: '0', party_id: null },
      { account_code: '1121', debit: '0', credit: '10011000', party_id: null },
    ]);
    expect(await partyLedgerBalance(supplierB, '331')).toBe('0');
  });

  it('rejects out-of-tolerance variances, non-VND invoices, cross-tenant attempts, and locked periods', async () => {
    const custC = randomUUID();
    await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Khach C')`, [o.orgId, custC]));

    const vndDoc = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custC,
      direction: 'sale',
      series: 'C26T',
      number: '00000303',
      date: '2026-10-05',
      total: '10000000',
    });
    const overLine = await importBankLine({
      date: '14/10/2026',
      moneyIn: '9.500.000',
      moneyOut: '',
      reference: 'OVER-303',
      description: 'CK OVER TOLERANCE 500K',
    });
    // 500,000 > max(50,000, 2% of 10,000,000 = 200,000) -> rejected cleanly.
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId: overLine, documentId: vndDoc, feeAccount: '6425' },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_FEE_SETTLEMENT_OUT_OF_TOLERANCE', status: 422 });

    // Cross-tenant attempt is rejected cleanly with 404.
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId: overLine, documentId: vndDoc, feeAccount: '6425' },
        { actor: asMfa(other.owner), orgId: other.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND', status: 404 });

    // Non-VND invoice is rejected cleanly.
    const usdDoc = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custC,
      direction: 'sale',
      series: 'C26T',
      number: '00000304',
      date: '2026-10-05',
      total: '5000000',
      currency: 'USD',
    });
    const usdLine = await importBankLine({
      date: '15/10/2026',
      moneyIn: '4.990.000',
      moneyOut: '',
      reference: 'USD-304',
      description: 'CK USD TEST',
    });
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId: usdLine, documentId: usdDoc, feeAccount: '6425' },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_FEE_SETTLEMENT_CURRENCY', status: 422 });

    // Period lock enforcement: lock 2026-09 and verify 2026-09-25 settlement is refused with PERIOD_LOCKED.
    const sepDoc = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custC,
      direction: 'sale',
      series: 'C26T',
      number: '00000305',
      date: '2026-09-10',
      total: '2000000',
    });
    const sepLine = await importBankLine({
      date: '25/09/2026',
      moneyIn: '1.990.000',
      moneyOut: '',
      reference: 'SEP-305',
      description: 'CK SEP LOCKED',
      period: '2026-09',
    });
    await rt.execute(
      'finance.period.lock',
      { month: '2026-09', legalEntityId: entity },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId: sepLine, documentId: sepDoc, feeAccount: '6425' },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
  });

  it('queues human-approved proposals via finance.bank.fee_settlement_propose and Ly helper with AI off', async () => {
    const custD = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Khach Ly AI', '0333333333')`, [o.orgId, custD]),
    );
    const docId = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custD,
      direction: 'sale',
      series: '1C26TLY',
      number: '00000404',
      date: '2026-10-18',
      total: '5000000',
    });
    const bankLineId = await importBankLine({
      date: '20/10/2026',
      moneyIn: '4.985.000',
      moneyOut: '',
      reference: 'MOMO-404',
      description: 'MOMO SETTLEMENT HD 00000404 MST 0333333333',
    });

    const found = await rt.query<BankFeeSettlementCandidates>(
      'finance.bank.fee_settlement_candidates',
      { bankAccount: '1121', period: '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const match = found.candidates.filter((c) => c.bankLineId === bankLineId && c.documentId === docId);
    expect(match).toHaveLength(1);
    expect(match[0]!.confidence).toBe('high');
    // Learned from earlier approved 6425 posting!
    expect(match[0]!.suggestedFeeAccount).toBe('6425');
    expect(match[0]!.feeAccountSource).toBe('learned');

    // Run autonomous Ly helper with AI completely off: queues human-approved proposal, never posts to ledger directly.
    const sweep = await proposeBankFeeSettlementsWithLy({
      candidates: match,
      aiReader: null,
      queueProposal: async (candidate) => {
        const res = await rt.execute<BankFeeSettlementProposeResult>(
          'finance.bank.fee_settlement_propose',
          {
            bankLineId: candidate.bankLineId,
            documentId: candidate.documentId,
            feeAccount: candidate.suggestedFeeAccount,
            legalEntityId: entity,
          },
          { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
        );
        return { proposalId: res.proposalId };
      },
    });
    expect(sweep.ai).toBe('off');
    expect(sweep.queuedProposalIds).toHaveLength(1);

    // Ledger balance is still 5,000,000 until a human approves the proposal!
    expect(await partyLedgerBalance(custD, '131')).toBe('5000000');

    // Bank line is immediately marked 'proposed', blocking duplicate proposals and direct match_with_fee!
    const whilePending = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121', period: '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(whilePending.lines.find((l) => l.id === bankLineId)?.state.status).toBe('proposed');

    await expect(
      rt.execute(
        'finance.bank.fee_settlement_propose',
        { bankLineId, documentId: docId, feeAccount: '6425', legalEntityId: entity },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED', status: 409 });

    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId, documentId: docId, feeAccount: '6425', legalEntityId: entity },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED', status: 409 });

    const proposal = await rt.query<{ status: string; revision: number }>(
      'kernel.inbox.get',
      { id: sweep.queuedProposalIds[0]! },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(proposal.status).toBe('pending');

    // Human owner approves the proposal with fresh MFA -> posts balanced 3-line cash_voucher + links bank_line_id + zeroes 131!
    await rt.execute(
      'kernel.proposal.approve',
      { id: sweep.queuedProposalIds[0]!, revision: proposal.revision },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    expect(await partyLedgerBalance(custD, '131')).toBe('0');
    const afterApproval = await rt.query<BankLines>(
      'finance.bank.lines',
      { bankAccount: '1121', period: '2026-10', legalEntityId: entity },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(afterApproval.lines.find((l) => l.id === bankLineId)?.state.status).toBe('matched');
  });

  it('attributes net-of-fee settlement to the exact invoice when a party has two open invoices (older A + newer B)', async () => {
    const custE = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Khach Hai Hoa Don', '0344444444')`, [o.orgId, custE]),
    );
    const invA = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custE,
      direction: 'sale',
      series: '1C26TAA',
      number: '00000501',
      date: '2026-10-01',
      total: '10000000',
    });
    const invB = await seedInvoice({
      orgId: o.orgId,
      legalEntityId: entity,
      partyId: custE,
      direction: 'sale',
      series: '1C26TAA',
      number: '00000502',
      date: '2026-10-10',
      total: '10000000',
    });
    const lineB = await importBankLine({
      date: '22/10/2026',
      moneyIn: '9.989.000',
      moneyOut: '',
      reference: 'VNPAY-502',
      description: 'VNPAY HD 00000502',
    });
    const lineA = await importBankLine({
      date: '23/10/2026',
      moneyIn: '9.989.000',
      moneyOut: '',
      reference: 'VNPAY-501',
      description: 'VNPAY HD 00000501',
    });

    // Settle the NEWER invoice B with fee first.
    await rt.execute<BankMatchWithFeeResult>(
      'finance.bank.match_with_fee',
      { bankLineId: lineB, documentId: invB, feeAccount: '6425', legalEntityId: entity },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(await partyLedgerBalance(custE, '131')).toBe('10000000');

    // Invoice B is now settled (attempting to settle B again is refused with INVOICE_ALREADY_SETTLED),
    // while older invoice A stays open for 10,000,000 and settles cleanly!
    await expect(
      rt.execute(
        'finance.bank.match_with_fee',
        { bankLineId: lineA, documentId: invB, feeAccount: '6425', legalEntityId: entity },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVOICE_ALREADY_SETTLED', status: 409 });

    await rt.execute<BankMatchWithFeeResult>(
      'finance.bank.match_with_fee',
      { bankLineId: lineA, documentId: invA, feeAccount: '6425', legalEntityId: entity },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(await partyLedgerBalance(custE, '131')).toBe('0');
  });
});
