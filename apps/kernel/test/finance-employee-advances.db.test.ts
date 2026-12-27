// SPDX-License-Identifier: AGPL-3.0-only
// Standalone TK 141 Employee Advances & Multi-line Expense Claims (#10102, Wave 5C-B1; Refs #10099) on PostgreSQL 17:
// - Zero ludy_hr dependency (uses ludy_kernel.party only).
// - Full R3 proposal lifecycle (create -> kernel.proposal.request -> kernel.proposal.approve) under lockBooks.
// - Advance disbursement (Nợ 141 / Có 111*/112*), settlement with refund_now / payout_now / keep_open,
//   direct out-of-pocket reimbursement, 5M VND non-cash VAT gate, deterministic PII-free ly_flags, and tenant isolation.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  AdvanceRequestListResult,
  EmployeeAdvanceView,
  ExpenseClaimDetailView,
  ExpenseClaimListResult,
  SupplierPayableList,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('standalone TK 141 employee advances & expense claims (#10102, Wave 5C-B1)', () => {
  const dbName = `ludy_test_emp_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@adv141.test`, name: null });

  type Org = { orgId: string; owner: string; adminUser: string; member: string; entity: string; employeePartyId: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asMfa(owner), `Công ty Tạm Ứng ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const employeePartyId = randomUUID();
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [
        orgId,
        adminUser,
        member,
      ]);
      await c.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Nguyễn Văn An')",
        [orgId, employeePartyId],
      );
    });
    const entity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]
        ?.id as string,
    );
    return { orgId, owner, adminUser, member, entity, employeePartyId };
  }

  async function requestAndApprove(o: Org, command: string, input: Record<string, unknown>, requester = o.member, approver = o.owner) {
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command, input },
      { actor: asMfa(requester), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    return rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      { actor: asMfa(approver), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  }

  async function balance141(o: Org, partyId: string): Promise<string> {
    return admin(async (c) => {
      const { rows } = await c.query<{ bal: string }>(
        `SELECT coalesce(sum(debit) - sum(credit), 0)::text AS bal
         FROM ludy_finance.journal_line
         WHERE org_id = $1 AND legal_entity_id = $2 AND account_code LIKE '141%' AND party_id = $3`,
        [o.orgId, o.entity, partyId],
      );
      return rows[0]?.bal ?? '0';
    });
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
    const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));
    const hashRoot = { id: 'k-adv-test-1', key: randomBytes(32) };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('disburses a TK 141 advance via R3 proposal and settles it with automatic refund_now delta voucher', async () => {
    const o = await makeOrg();

    // 1. Member creates a draft advance for 5,000,000 VND.
    const created = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-01',
        dueDate: '2026-10-20',
        amount: '5000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng công tác Đà Nẵng',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(created.status).toBe('draft');
    expect(created.remainingAmount).toBe('5000000');

    // 2. Member requests approval, owner approves with fresh MFA -> posts Nợ 141 / Có 1111.
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: created.id });

    const disbursed = await rt.query<EmployeeAdvanceView | null>(
      'finance.advance_request.get',
      { advanceId: created.id },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(disbursed?.status).toBe('disbursed');
    expect(disbursed?.payoutVoucherId).toBeTruthy();
    expect(disbursed?.payoutJournalEntryId).toBeTruthy();
    expect(Number(await balance141(o, o.employeePartyId))).toBe(5_000_000);

    // 3. Employee submits expense claim of 3,300,000 VND (bank-paid) with refund_now for the 1,700,000 VND excess.
    const claim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'advance_settlement',
        advanceId: created.id,
        claimDate: '2026-10-10',
        title: 'Quyết toán công tác Đà Nẵng',
        deltaMode: 'refund_now',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-05',
            description: 'Vé máy bay khứ hồi',
            expenseAccount: '6422',
            amountNet: '3000000',
            vatAmount: '300000',
            vatDeductible: true,
            paymentMethod: 'bank',
            vendorName: 'Vietnam Airlines',
            vendorTaxCode: '0101234561',
            invoiceNumber: '0009911',
            invoiceDate: '2026-10-05',
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(claim.deltaAmount).toBe('-1700000');
    expect(claim.deltaMode).toBe('refund_now');
    expect(claim.hasVatNonCashRisk).toBe(false);

    // 4. Approve settlement -> posts settlement JE (Nợ 6422 3M, Nợ 1331 300k / Có 141 3.3M) + receipt voucher (Nợ 1111 1.7M / Có 141 1.7M).
    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: claim.id });

    const settledClaim = await rt.query<ExpenseClaimDetailView | null>(
      'finance.expense_claim.get',
      { claimId: claim.id },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(settledClaim?.status).toBe('approved');
    expect(settledClaim?.settlementJournalEntryId).toBeTruthy();
    expect(settledClaim?.deltaVoucherId).toBeTruthy();

    const settledAdv = await rt.query<EmployeeAdvanceView | null>(
      'finance.advance_request.get',
      { advanceId: created.id },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(settledAdv?.status).toBe('settled');
    expect(settledAdv?.settledAmount).toBe('5000000');
    expect(settledAdv?.remainingAmount).toBe('0');
    expect(Number(await balance141(o, o.employeePartyId))).toBe(0);
  });

  it('enforces the 5M VND non-cash VAT gate and supports direct out-of-pocket reimbursement', async () => {
    const o = await makeOrg();

    // Cash-paid line >= 5M VND with vatDeductible = true is blocked at prepare unless acknowledged.
    const blockedClaim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-10-15',
        title: 'Hoàn chi mua thiết bị văn phòng',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-15',
            description: 'Mua máy in văn phòng',
            expenseAccount: '6422',
            amountNet: '5000000',
            vatAmount: '500000',
            vatDeductible: true,
            paymentMethod: 'cash',
            vendorName: 'Công ty Thiết Bị ABC',
            vendorTaxCode: '0301112223',
            invoiceNumber: '0000555',
            invoiceDate: '2026-10-15',
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(blockedClaim.hasVatNonCashRisk).toBe(true);
    expect(blockedClaim.lyFlags).toEqual([
      { code: 'non_cash_vat_risk_5m', severity: 'blocker', lineNos: [1], count: 1, threshold: '5000000' },
    ]);

    await expect(
      rt.execute(
        'kernel.proposal.request',
        { command: 'finance.expense_claim.approve', input: { claimId: blockedClaim.id } },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/5 triệu VND/);

    // Explicit acknowledgement allows proposal and posts direct reimbursement cash voucher.
    await requestAndApprove(o, 'finance.expense_claim.approve', {
      claimId: blockedClaim.id,
      acknowledgeNonCashVatRisk: true,
    });

    const listed = await rt.query<ExpenseClaimListResult>(
      'finance.expense_claim.list',
      { kind: 'direct_reimbursement', status: 'approved' },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(listed.items.some((c) => c.id === blockedClaim.id && c.deltaVoucherId !== null)).toBe(true);
  });

  it('supports extra payout_now on overspent advance, cancel of drafts, and cross-org isolation', async () => {
    const o1 = await makeOrg();
    const o2 = await makeOrg();

    const adv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o1.employeePartyId,
        advanceDate: '2026-10-01',
        amount: '2000000',
        payoutAccount: '1121',
        purpose: 'Tạm ứng tiếp khách',
      },
      { actor: asMfa(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o1, 'finance.advance_request.approve', { advanceId: adv.id });

    // Overspent: 3,000,000 vs 2,000,000 advance -> payout_now 1,000,000 via bank 1121.
    const claim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o1.employeePartyId,
        kind: 'advance_settlement',
        advanceId: adv.id,
        claimDate: '2026-10-12',
        title: 'Quyết toán vượt tạm ứng',
        deltaMode: 'payout_now',
        payoutAccount: '1121',
        lines: [
          {
            expenseDate: '2026-10-11',
            description: 'Chi tiếp khách đối tác',
            expenseAccount: '6422',
            amountNet: '3000000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
          },
        ],
      },
      { actor: asMfa(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    expect(claim.deltaAmount).toBe('1000000');

    await requestAndApprove(o1, 'finance.expense_claim.approve', { claimId: claim.id });
    expect(Number(await balance141(o1, o1.employeePartyId))).toBe(0);

    // Cross-org isolation: org 2 cannot see org 1's advance or claim.
    const foreignAdv = await rt.query<EmployeeAdvanceView | null>(
      'finance.advance_request.get',
      { advanceId: adv.id },
      { actor: asMfa(o2.owner), orgId: o2.orgId },
    );
    expect(foreignAdv).toBeNull();

    // Draft cancellation works cleanly.
    const draftAdv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o1.employeePartyId,
        advanceDate: '2026-10-15',
        amount: '1000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng hủy',
      },
      { actor: asMfa(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    const cancelled = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.cancel',
      { advanceId: draftAdv.id },
      { actor: asMfa(o1.member), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    expect(cancelled.status).toBe('cancelled');

    const advList = await rt.query<AdvanceRequestListResult>(
      'finance.advance_request.list',
      { status: 'cancelled' },
      { actor: asMfa(o1.owner), orgId: o1.orgId },
    );
    expect(advList.items.some((a) => a.id === draftAdv.id)).toBe(true);
  });

  it('refuses double-settling a pre-booked 331 purchase document and refuses claimDate < advanceDate', async () => {
    const o = await makeOrg();
    const supplierPartyId = randomUUID();
    const docId = randomUUID();
    const docEntryId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Thiết Bị XYZ')", [
        o.orgId,
        supplierPartyId,
      ]);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '0007777', '2026-10-02', 'VND', 1000000, 100000, 1100000)`,
        [o.orgId, docId, o.entity, supplierPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-02', 'Hóa đơn mua vào NCC', 'finance.purchase_document', $3, $4)`,
        [o.orgId, docEntryId, docId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1, $2, 1, '6422', 1000000, 0, NULL, $4),
           ($1, $2, 2, '1331', 100000, 0, NULL, $4),
           ($1, $2, 3, '331', 0, 1100000, $3, $4)`,
        [o.orgId, docEntryId, supplierPartyId, o.entity],
      );
      await c.query('COMMIT');
    });

    const adv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-05',
        amount: '3000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng thanh toán NCC',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: adv.id });

    // Refuses settlement dated before advance_date.
    await expect(
      rt.execute(
        'finance.expense_claim.create',
        {
          partyId: o.employeePartyId,
          kind: 'advance_settlement',
          advanceId: adv.id,
          claimDate: '2026-10-04',
          title: 'Quyết toán sai ngày',
          deltaMode: 'keep_open',
          lines: [
            {
              expenseDate: '2026-10-04',
              description: 'Thanh toán hóa đơn NCC',
              expenseAccount: '6422',
              amountNet: '1100000',
              vatAmount: '0',
              vatDeductible: false,
              paymentMethod: 'bank',
              purchaseDocumentId: docId,
            },
          ],
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/Ngày quyết toán/);

    // First claim linked to docId succeeds and settles 331.
    const claim1 = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'advance_settlement',
        advanceId: adv.id,
        claimDate: '2026-10-06',
        title: 'Quyết toán hóa đơn NCC lần 1',
        deltaMode: 'keep_open',
        lines: [
          {
            expenseDate: '2026-10-06',
            description: 'Thanh toán hóa đơn NCC',
            expenseAccount: '6422',
            amountNet: '1100000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
            purchaseDocumentId: docId,
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: claim1.id });

    // Second claim referencing the same already-settled purchase document is refused.
    await expect(
      rt.execute(
        'finance.expense_claim.create',
        {
          partyId: o.employeePartyId,
          kind: 'advance_settlement',
          advanceId: adv.id,
          claimDate: '2026-10-07',
          title: 'Quyết toán trùng hóa đơn NCC',
          deltaMode: 'keep_open',
          lines: [
            {
              expenseDate: '2026-10-07',
              description: 'Thanh toán trùng hóa đơn NCC',
              expenseAccount: '6422',
              amountNet: '1100000',
              vatAmount: '0',
              vatDeductible: false,
              paymentMethod: 'bank',
              purchaseDocumentId: docId,
            },
          ],
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/Chứng từ mua vào liên kết/);

    // Supplier payment for the same already-claimed purchase document is also refused.
    await expect(
      rt.execute(
        'finance.supplier_payment.prepare',
        { purchaseDocumentId: docId },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/quyết toán|hoàn chi/);

    // Reverse order: a second open purchase document with a pending supplier payment proposal cannot be claimed.
    const docId2 = randomUUID();
    const docEntryId2 = randomUUID();
    const pendingSpProposalId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '0007778', '2026-10-03', 'VND', 2000000, 200000, 2200000)`,
        [o.orgId, docId2, o.entity, supplierPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-03', 'Hóa đơn mua vào NCC 2', 'finance.purchase_document', $3, $4)`,
        [o.orgId, docEntryId2, docId2, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1, $2, 1, '6422', 2000000, 0, NULL, $4),
           ($1, $2, 2, '1331', 200000, 0, NULL, $4),
           ($1, $2, 3, '331', 0, 2200000, $3, $4)`,
        [o.orgId, docEntryId2, supplierPartyId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, title, payload, eligible_approvers, authors, status)
         VALUES ($1, $2, $3, 'finance.supplier_payment', 'finance.supplier_payment.record', 'Chi NCC', $4::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending')`,
        [o.orgId, pendingSpProposalId, o.entity, JSON.stringify({ purchaseDocumentId: docId2 }), o.owner],
      );
      await c.query('COMMIT');
    });

    await expect(
      rt.execute(
        'finance.expense_claim.create',
        {
          partyId: o.employeePartyId,
          kind: 'advance_settlement',
          advanceId: adv.id,
          claimDate: '2026-10-07',
          title: 'Quyết toán hóa đơn đang chờ chi NCC',
          deltaMode: 'keep_open',
          lines: [
            {
              expenseDate: '2026-10-07',
              description: 'Thanh toán hóa đơn NCC 2',
              expenseAccount: '6422',
              amountNet: '1500000',
              vatAmount: '0',
              vatDeductible: false,
              paymentMethod: 'bank',
              purchaseDocumentId: docId2,
            },
          ],
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/Chứng từ mua vào liên kết/);
  });

  it('keeps TK 331 reservation parity for expense claims so paying unpaid Bill B succeeds after Bill A claim is approved (#10238)', async () => {
    const o = await makeOrg();
    const supplierPartyId = randomUUID();
    const billA = randomUUID();
    const billB = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Parity 331')", [
        o.orgId,
        supplierPartyId,
      ]);
      for (const [docId, invNo, date, net, vat, total] of [
        [billA, '0008001', '2026-10-01', 1000000, 100000, 1100000],
        [billB, '0008002', '2026-10-02', 2000000, 200000, 2200000],
      ] as const) {
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document
             (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', $5, $6, 'VND', $7, $8, $9)`,
          [o.orgId, docId, o.entity, supplierPartyId, invNo, date, net, vat, total],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, 'Hóa đơn mua vào', 'finance.purchase_document', $4, $5)`,
          [o.orgId, entryId, date, docId, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES
             ($1, $2, 1, '6422', $3, 0, NULL, $6),
             ($1, $2, 2, '1331', $4, 0, NULL, $6),
             ($1, $2, 3, '331', 0, $5, $7, $6)`,
          [o.orgId, entryId, net, vat, total, o.entity, supplierPartyId],
        );
      }
      await c.query('COMMIT');
    });

    await rt.execute(
      'finance.supplier_bank_account.add',
      { partyId: supplierPartyId, bankName: 'Vietcombank', accountHolder: 'NCC Parity', accountNumber: '012345678901' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const adv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-03',
        amount: '2000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng thanh toán Bill A',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: adv.id });

    // Draft claim on Bill A reserves Bill A on payable list while keeping Bill B askable.
    const claimA = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'advance_settlement',
        advanceId: adv.id,
        claimDate: '2026-10-04',
        title: 'Quyết toán Bill A',
        deltaMode: 'keep_open',
        lines: [
          {
            expenseDate: '2026-10-04',
            description: 'Thanh toán Bill A',
            expenseAccount: '6422',
            amountNet: '1100000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
            purchaseDocumentId: billA,
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const payableDuringDraft = await rt.query<SupplierPayableList>(
      'finance.supplier_payment.payable',
      {},
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(payableDuringDraft.items.map((i) => i.purchaseDocumentId)).toEqual([billB]);

    // Approve claim on Bill A (debits TK 331 by 1,100,000; remaining 331 = 2,200,000 for Bill B).
    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: claimA.id });

    const payableAfterApprove = await rt.query<SupplierPayableList>(
      'finance.supplier_payment.payable',
      {},
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    expect(payableAfterApprove.items.map((i) => i.purchaseDocumentId)).toEqual([billB]);

    // Preparing supplier payment on unpaid Bill B MUST succeed (never 409 SUPPLIER_PAYMENT_LEDGER_SETTLED).
    const preparedB = await rt.execute<{ kind: string; payload: { purchaseDocumentId: string; amount: string } }>(
      'finance.supplier_payment.prepare',
      { purchaseDocumentId: billB },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(preparedB.payload.purchaseDocumentId).toBe(billB);
    expect(preparedB.payload.amount).toBe('2200000');
  });

  it('refuses journal reversal of advance payout, approved claim settlement/delta, and claim-linked purchase docs (#10238)', async () => {
    const o = await makeOrg();
    const supplierPartyId = randomUUID();
    const billId = randomUUID();
    const billEntryId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Reversal Guard')", [
        o.orgId,
        supplierPartyId,
      ]);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', '0009001', '2026-10-01', 'VND', 1000000, 100000, 1100000)`,
        [o.orgId, billId, o.entity, supplierPartyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-01', 'Hóa đơn mua vào guard', 'finance.purchase_document', $3, $4)`,
        [o.orgId, billEntryId, billId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1, $2, 1, '6422', 1000000, 0, NULL, $4),
           ($1, $2, 2, '1331', 100000, 0, NULL, $4),
           ($1, $2, 3, '331', 0, 1100000, $3, $4)`,
        [o.orgId, billEntryId, supplierPartyId, o.entity],
      );
      await c.query('COMMIT');
    });

    // 1. Disburse an advance and settle it with refund_now so both settlement JE and delta voucher JE exist.
    const adv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-02',
        amount: '3000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng kiểm thử đảo bút toán',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: adv.id });
    const disbursedAdv = await rt.query<EmployeeAdvanceView | null>(
      'finance.advance_request.get',
      { advanceId: adv.id },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    const payoutJeId = disbursedAdv?.payoutJournalEntryId as string;
    expect(payoutJeId).toBeTruthy();

    // prepareReversal refuses advance payout JE.
    await expect(
      rt.execute(
        'finance.journal.prepare_reversal',
        { entryId: payoutJeId, entryDate: '2026-10-05', reason: 'Thử đảo tạm ứng' },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EMPLOYEE_ADVANCE_DISBURSED' });

    const claim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'advance_settlement',
        advanceId: adv.id,
        claimDate: '2026-10-05',
        title: 'Quyết toán có hoàn ứng',
        deltaMode: 'refund_now',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-05',
            description: 'Chi phí công tác',
            expenseAccount: '6422',
            amountNet: '2000000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: claim.id });
    const approvedClaim = await rt.query<ExpenseClaimDetailView | null>(
      'finance.expense_claim.get',
      { claimId: claim.id },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    const settlementJeId = approvedClaim?.settlementJournalEntryId as string;
    const deltaVoucherId = approvedClaim?.deltaVoucherId as string;
    expect(settlementJeId).toBeTruthy();
    expect(deltaVoucherId).toBeTruthy();

    const deltaJeId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        "SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'finance.cash_voucher' AND source_id = $2",
        [o.orgId, deltaVoucherId],
      );
      return rows[0]?.id as string;
    });
    expect(deltaJeId).toBeTruthy();

    // prepareReversal refuses both settlement JE and delta voucher JE.
    await expect(
      rt.execute(
        'finance.journal.prepare_reversal',
        { entryId: settlementJeId, entryDate: '2026-10-06', reason: 'Thử đảo quyết toán' },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_APPROVED' });

    await expect(
      rt.execute(
        'finance.journal.prepare_reversal',
        { entryId: deltaJeId, entryDate: '2026-10-06', reason: 'Thử đảo phiếu hoàn ứng' },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_APPROVED' });

    // reverseEntry (proposal approval) also refuses payout, settlement, and delta JEs even if a pending proposal exists.
    for (const [entryId, expectedCode] of [
      [payoutJeId, 'EMPLOYEE_ADVANCE_DISBURSED'],
      [settlementJeId, 'EXPENSE_CLAIM_APPROVED'],
      [deltaJeId, 'EXPENSE_CLAIM_APPROVED'],
    ] as const) {
      const propId = randomUUID();
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, title, payload, eligible_approvers, authors, status)
           VALUES ($1, $2, $3, 'finance.journal_reversal', 'finance.journal.reverse', 'Đảo bút toán', $4::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending')`,
          [o.orgId, propId, o.entity, JSON.stringify({ entryId, entryDate: '2026-10-06', reason: 'Thử duyệt đảo' }), o.owner],
        );
      });
      await expect(
        rt.execute(
          'kernel.proposal.approve',
          { id: propId, revision: 1 },
          { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: expectedCode });
    }

    // 2. Purchase document linked to a draft expense claim:
    // Request reversal BEFORE claim creation, then create draft claim -> both prepareReversal (on another attempt) & approve (reverseEntry) refuse!
    const { proposalId: billRevPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: billEntryId, entryDate: '2026-10-06', reason: 'Đảo hóa đơn mua vào' },
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const draftClaim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-10-06',
        title: 'Hoàn chi gắn hóa đơn NCC',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-06',
            description: 'Thanh toán hóa đơn NCC',
            expenseAccount: '6422',
            amountNet: '1100000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
            purchaseDocumentId: billId,
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // reverseEntry refuses while draft claim is linked.
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: billRevPropId, revision: 1 },
        { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_DOCUMENT_LINKED' });

    // Cancel the draft claim -> reversal now succeeds.
    await rt.execute(
      'finance.expense_claim.cancel',
      { claimId: draftClaim.id },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const reversed = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: billRevPropId, revision: 1 },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(reversed.journalEntryId).toBeTruthy();
  });

  it('subtracts approved supplier_payment amounts from open TK 331 payable when validating expense claim lines (#10238)', async () => {
    const o = await makeOrg();
    const supplierPartyId = randomUUID();
    const billX = randomUUID();
    const billY = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Approved SP')", [
        o.orgId,
        supplierPartyId,
      ]);
      for (const [docId, invNo, date, total] of [
        [billX, '0009101', '2026-10-01', 1000000],
        [billY, '0009102', '2026-10-02', 2000000],
      ] as const) {
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document
             (org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, 'purchase', $4, '1C26TAA', $5, $6, 'VND', $7, 0, $7)`,
          [o.orgId, docId, o.entity, supplierPartyId, invNo, date, total],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, 'Hóa đơn mua vào', 'finance.purchase_document', $4, $5)`,
          [o.orgId, entryId, date, docId, o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES
             ($1, $2, 1, '6422', $3, 0, NULL, $4),
             ($1, $2, 2, '331', 0, $3, $5, $4)`,
          [o.orgId, entryId, total, o.entity, supplierPartyId],
        );
      }
      await c.query('COMMIT');
    });

    // Add supplier bank account and approve a supplier_payment (status = 'approved') for Bill Y (2,000,000).
    await rt.execute(
      'finance.supplier_bank_account.add',
      { partyId: supplierPartyId, bankName: 'Vietcombank', accountHolder: 'NCC Approved SP', accountNumber: '098765432109' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.supplier_payment.record', { purchaseDocumentId: billY }, o.owner, o.adminUser);

    // Post a plain debit to TK 331 of 500,000 so total 331 balance = 2,500,000, minus 2,000,000 approved SP = 500,000 open.
    await admin(async (c) => {
      await c.query('BEGIN');
      const jeId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-03', 'Chi trả trước NCC', 'finance.journal_voucher', $3, $4)`,
        [o.orgId, jeId, randomUUID(), o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1, $2, 1, '331', 500000, 0, $3, $4),
           ($1, $2, 2, '1111', 0, 500000, NULL, $4)`,
        [o.orgId, jeId, supplierPartyId, o.entity],
      );
      await c.query('COMMIT');
    });

    // Claiming 1,000,000 against Bill X exceeds the 500,000 open payable (after subtracting approved SP on Bill Y).
    await expect(
      rt.execute(
        'finance.expense_claim.create',
        {
          partyId: o.employeePartyId,
          kind: 'direct_reimbursement',
          claimDate: '2026-10-04',
          title: 'Hoàn chi vượt công nợ mở sau khi trừ khoản chi NCC đã duyệt',
          payoutAccount: '1111',
          lines: [
            {
              expenseDate: '2026-10-04',
              description: 'Thanh toán Bill X',
              expenseAccount: '6422',
              amountNet: '1000000',
              vatAmount: '0',
              vatDeductible: false,
              paymentMethod: 'bank',
              purchaseDocumentId: billX,
            },
          ],
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_INVALID_DOCUMENT' });

    // Claiming 500,000 against Bill X fits within the remaining 500,000 open payable and succeeds.
    const okClaim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-10-04',
        title: 'Hoàn chi trong hạn mức công nợ mở',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-04',
            description: 'Thanh toán một phần Bill X',
            expenseAccount: '6422',
            amountNet: '500000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
            purchaseDocumentId: billX,
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(okClaim.totalAmount).toBe('500000');
  });

  it('supports return-only 100% cash refund, partial cash refunds, refund after keep_open claim, and rejects over-refunds (#11438)', async () => {
    const o = await makeOrg();
    const o2 = await makeOrg();

    // 1. Full 100% cash refund (cancelled trip: zero expense receipts, Dr 1111 / Cr 141).
    const advFull = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-01',
        amount: '4000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng công tác hủy chuyến',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Draft (not yet disbursed) advance cannot be refunded.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-02',
            amount: '4000000',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_NOT_OPEN' });

    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: advFull.id });
    expect(Number(await balance141(o, o.employeePartyId))).toBe(4_000_000);

    // Refuses non-cash/bank receipt account, refund date before advance date, over-refund, and cross-org refund.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-02',
            amount: '1000000',
            receiptAccount: '6422',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_REFUND_INVALID' });

    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-09-30',
            amount: '1000000',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_REFUND_INVALID' });

    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-02',
            amount: '4000001',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_REFUND_EXCEEDS_REMAINING' });

    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-02',
            amount: '1000000',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o2.member), orgId: o2.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_NOT_FOUND' });

    // Pending refund proposal populates kernel.inbox.get.advanceRefund and blocks a concurrent refund proposal.
    const { proposalId: pendingRefundPropId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.advance_request.refund_approve',
        input: {
          advanceId: advFull.id,
          refundDate: '2026-10-03',
          amount: '4000000',
          receiptAccount: '1111',
          note: 'Hoàn quỹ 100% do hủy chuyến công tác',
        },
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const refundDetail = await rt.query<{
      total: string | null;
      issueDate: string | null;
      advanceRefund?: { advanceId: string; amount: string; receiptAccount: string } | null;
    } | null>('kernel.inbox.get', { id: pendingRefundPropId }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(refundDetail?.total).toBe('4000000');
    expect(refundDetail?.issueDate).toBe('2026-10-03');
    expect(refundDetail?.advanceRefund).toMatchObject({
      advanceId: advFull.id,
      amount: '4000000',
      receiptAccount: '1111',
    });

    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-03',
            amount: '1000000',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_SETTLEMENT_PENDING' });

    const fullRefundResult = (await rt.execute(
      'kernel.proposal.approve',
      { id: pendingRefundPropId, revision: 1 },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    )) as { advance: EmployeeAdvanceView; voucherId: string; journalEntryId: string; voucherCode: string };

    expect(fullRefundResult.advance.status).toBe('settled');
    expect(fullRefundResult.advance.settledAmount).toBe('4000000');
    expect(fullRefundResult.advance.remainingAmount).toBe('0');
    expect(fullRefundResult.voucherId).toBeTruthy();
    expect(fullRefundResult.journalEntryId).toBeTruthy();
    expect(Number(await balance141(o, o.employeePartyId))).toBe(0);

    // Verify balanced Dr 1111 / Cr 141 journal lines on the refund voucher.
    const fullRefundLines = await admin(async (c) => {
      const { rows } = await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
        `SELECT account_code, debit::text, credit::text, party_id
           FROM ludy_finance.journal_line
          WHERE org_id = $1 AND entry_id = $2
          ORDER BY line_no ASC`,
        [o.orgId, fullRefundResult.journalEntryId],
      );
      return rows;
    });
    expect(fullRefundLines).toEqual([
      { account_code: '1111', debit: '4000000.0000', credit: '0.0000', party_id: null },
      { account_code: '141', debit: '0.0000', credit: '4000000.0000', party_id: o.employeePartyId },
    ]);

    // Reversing the approved refund voucher JE is refused so TK 141 subledger cannot drift.
    await expect(
      rt.execute(
        'finance.journal.prepare_reversal',
        { entryId: fullRefundResult.journalEntryId, entryDate: '2026-10-04', reason: 'Thử đảo phiếu thu hoàn ứng' },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'EMPLOYEE_ADVANCE_REFUNDED' });

    // Already-settled advance refuses any further cash refund.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advFull.id,
            refundDate: '2026-10-04',
            amount: '1000',
            receiptAccount: '1111',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_NOT_OPEN' });

    // 2. Partial cash refund via bank (1121 -> Dr 1121 / Cr 141), then second refund closes advance.
    const advPartial = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-05',
        amount: '5000000',
        payoutAccount: '1121',
        purpose: 'Tạm ứng mua vật tư',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: advPartial.id });

    const partial1 = (await requestAndApprove(o, 'finance.advance_request.refund_approve', {
      advanceId: advPartial.id,
      refundDate: '2026-10-06',
      amount: '2000000',
      receiptAccount: '1121',
      note: 'Hoàn ứng đợt 1 qua chuyển khoản',
    })) as { advance: EmployeeAdvanceView; journalEntryId: string };
    expect(partial1.advance.status).toBe('partially_settled');
    expect(partial1.advance.settledAmount).toBe('2000000');
    expect(partial1.advance.remainingAmount).toBe('3000000');
    expect(Number(await balance141(o, o.employeePartyId))).toBe(3_000_000);

    // Over-refund against remaining 3,000,000 is rejected.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.advance_request.refund_approve',
          input: {
            advanceId: advPartial.id,
            refundDate: '2026-10-07',
            amount: '3000001',
            receiptAccount: '1121',
          },
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_REFUND_EXCEEDS_REMAINING' });

    const partial2 = (await requestAndApprove(o, 'finance.advance_request.refund_approve', {
      advanceId: advPartial.id,
      refundDate: '2026-10-08',
      amount: '3000000',
      receiptAccount: '1111',
    })) as { advance: EmployeeAdvanceView };
    expect(partial2.advance.status).toBe('settled');
    expect(partial2.advance.settledAmount).toBe('5000000');
    expect(partial2.advance.remainingAmount).toBe('0');
    expect(Number(await balance141(o, o.employeePartyId))).toBe(0);

    // 3. Remaining cash refund after a prior keep_open expense claim.
    const advMixed = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: o.employeePartyId,
        advanceDate: '2026-10-10',
        amount: '6000000',
        payoutAccount: '1111',
        purpose: 'Tạm ứng công tác Hà Nội',
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: advMixed.id });

    const keepOpenClaim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'advance_settlement',
        advanceId: advMixed.id,
        claimDate: '2026-10-12',
        title: 'Quyết toán đợt 1 (giữ dư mở)',
        deltaMode: 'keep_open',
        lines: [
          {
            expenseDate: '2026-10-11',
            description: 'Khách sạn Hà Nội',
            expenseAccount: '6422',
            amountNet: '3500000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: keepOpenClaim.id });
    expect(Number(await balance141(o, o.employeePartyId))).toBe(2_500_000);

    // Return remaining 2,500,000 in cash to close the advance cleanly.
    const finalRefund = (await requestAndApprove(o, 'finance.advance_request.refund_approve', {
      advanceId: advMixed.id,
      refundDate: '2026-10-15',
      amount: '2500000',
      receiptAccount: '1111',
      note: 'Hoàn quỹ phần dư sau quyết toán đợt 1',
    })) as { advance: EmployeeAdvanceView };
    expect(finalRefund.advance.status).toBe('settled');
    expect(finalRefund.advance.settledAmount).toBe('6000000');
    expect(finalRefund.advance.remainingAmount).toBe('0');
    expect(Number(await balance141(o, o.employeePartyId))).toBe(0);
  });

  it('supports end-to-end US GAAP (USD) advance disbursement, refund, and expense claim on 1000/1010/1130/1150/6200 (#12202)', async () => {
    const owner = await identity('us-owner');
    const { orgId } = await createOrg(rt, asMfa(owner), `US Advances ${randomUUID().slice(0, 6)}`, randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const adminUser = await identity('us-admin');
    const member = await identity('us-member');
    const employeePartyId = randomUUID();
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [
        orgId,
        adminUser,
        member,
      ]);
      await c.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Alex Rivera')",
        [orgId, employeePartyId],
      );
    });
    const entity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]
        ?.id as string,
    );
    const o: Org = { orgId, owner, adminUser, member, entity, employeePartyId };

    await rt.execute(
      'finance.books.configure_global',
      { regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const balance1130 = async () =>
      admin(async (c) => {
        const { rows } = await c.query<{ bal: string }>(
          `SELECT coalesce(sum(debit) - sum(credit), 0)::text AS bal
           FROM ludy_finance.journal_line
           WHERE org_id = $1 AND legal_entity_id = $2 AND account_code = '1130' AND party_id = $3`,
          [orgId, entity, employeePartyId],
        );
        return rows[0]?.bal ?? '0';
      });

    // Rejects VN payout account 1111 on US GAAP books
    await expect(
      rt.execute(
        'finance.advance_request.create',
        {
          partyId: employeePartyId,
          advanceDate: '2026-10-01',
          amount: '500.50',
          payoutAccount: '1111',
          purpose: 'Wrong chart account',
        },
        { actor: asMfa(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ADVANCE_INVALID' });

    // 1. Create and approve a USD advance on bank account 1010 -> Dr 1130 / Cr 1010
    const adv = await rt.execute<EmployeeAdvanceView>(
      'finance.advance_request.create',
      {
        partyId: employeePartyId,
        advanceDate: '2026-10-01',
        dueDate: '2026-10-20',
        amount: '500.50',
        payoutAccount: '1010',
        purpose: 'Client travel advance',
      },
      { actor: asMfa(member), orgId, idempotencyKey: randomUUID() },
    );
    expect(adv.currency).toBe('USD');
    expect(adv.amount).toBe('500.5');

    await requestAndApprove(o, 'finance.advance_request.approve', { advanceId: adv.id });
    expect(Number(await balance1130())).toBeCloseTo(500.5, 4);

    // 2. Partial cash refund on 1000 -> Dr 1000 / Cr 1130
    const refunded = (await requestAndApprove(o, 'finance.advance_request.refund_approve', {
      advanceId: adv.id,
      refundDate: '2026-10-05',
      amount: '100.25',
      receiptAccount: '1000',
      note: 'Returned unused cash',
    })) as { advance: EmployeeAdvanceView };
    expect(refunded.advance.status).toBe('partially_settled');
    expect(refunded.advance.remainingAmount).toBe('400.25');
    expect(Number(await balance1130())).toBeCloseTo(400.25, 4);

    // 3. Expense claim settlement with international expense (6200) + input tax (1150) + refund_now on 1010
    const claim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: employeePartyId,
        kind: 'advance_settlement',
        advanceId: adv.id,
        claimDate: '2026-10-10',
        title: 'Client travel settlement',
        deltaMode: 'refund_now',
        payoutAccount: '1010',
        lines: [
          {
            expenseDate: '2026-10-08',
            description: 'Hotel and flights',
            expenseAccount: '6200',
            amountNet: '300.00',
            vatAmount: '25.50',
            vatDeductible: true,
            paymentMethod: 'cash',
            invoiceNumber: 'INV-US-1001',
          },
        ],
      },
      { actor: asMfa(member), orgId, idempotencyKey: randomUUID() },
    );
    expect(claim.hasVatNonCashRisk).toBe(false);
    expect(claim.totalAmount).toBe('325.5');
    expect(claim.deltaAmount).toBe('-74.75');

    await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: claim.id });
    expect(Number(await balance1130())).toBeCloseTo(0, 4);

    // 4. Direct reimbursement in USD on 6200 / 1010
    const direct = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: employeePartyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-10-12',
        title: 'SaaS conference pass',
        deltaMode: 'payout_now',
        payoutAccount: '1010',
        lines: [
          {
            expenseDate: '2026-10-11',
            description: 'Conference ticket',
            expenseAccount: '6200',
            amountNet: '199.95',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
          },
        ],
      },
      { actor: asMfa(member), orgId, idempotencyKey: randomUUID() },
    );
    const approvedDirect = (await requestAndApprove(o, 'finance.expense_claim.approve', { claimId: direct.id })) as {
      claim: ExpenseClaimDetailView;
      deltaVoucherId: string | null;
    };
    expect(approvedDirect.claim.status).toBe('approved');
    expect(approvedDirect.deltaVoucherId).toBeTruthy();
  });

  it('supports dedicated expense_receipt uploads without ingestion events, reuses upload/email files, preserves isolation, and attaches to claim lines (#13193)', async () => {
    const o = await makeOrg();
    const otherOrg = await makeOrg();
    const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    const workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const WORKER = { type: 'system' as const, component: 'worker' };

    try {
    const ingest = (
      orgId: string,
      userId: string,
      bytes: Uint8Array,
      source: 'expense_receipt' | 'upload' | 'email' | 'agreement' | 'sign_document' | 'social' | 'import',
      contentType = 'application/pdf',
      legalEntityId?: string,
    ) => {
      const sha = sha256Hex(bytes);
      const targetRt = source === 'email' ? workerRt : rt;
      return targetRt.execute<{ fileId: string; duplicate: boolean }>(
        'kernel.file.ingest',
        {
          filename: 'receipt.pdf',
          contentType,
          sizeBytes: bytes.byteLength,
          sha256: sha,
          storageKey: `org/${orgId}/${sha}`,
          generation: `content:${sha}`,
          source,
          ...(legalEntityId ? { legalEntityId } : {}),
        },
        {
          actor: source === 'email' ? { type: 'system', component: 'test-inbound' } : asMfa(userId),
          orgId,
          idempotencyKey: randomUUID(),
        },
      );
    };

    const ingestedEventCount = (orgId: string, fileId: string) =>
      admin(async (c) => {
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
           WHERE org_id = $1 AND type = 'kernel.file.ingested' AND payload->>'fileId' = $2`,
          [orgId, fileId],
        );
        return Number(res.rows[0]?.n ?? '0');
      });

    // 1. Staged upload grant accepts purpose 'expense_receipt' (file_upload_purpose_check).
    const grant = await rt.execute<{ uploadId: string; stagingKey: string; maxBytes: number }>(
      'kernel.file.upload.begin',
      { purpose: 'expense_receipt' },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(grant.uploadId).toBeTruthy();

    // 2. Standalone expense_receipt insert: stored as source='expense_receipt', emits zero kernel.file.ingested events, hidden from Inbox.
    const standaloneBytes = new TextEncoder().encode(`%PDF-1.4 standalone-receipt-${randomUUID()}`);
    const standalone = await ingest(o.orgId, o.member, standaloneBytes, 'expense_receipt');
    expect(standalone.duplicate).toBe(false);
    expect(await ingestedEventCount(o.orgId, standalone.fileId)).toBe(0);
    const recentBeforeUpload = await rt.query<Array<{ id: string }>>(
      'kernel.files.recent',
      {},
      { actor: asMfa(o.member), orgId: o.orgId },
    );
    expect(recentBeforeUpload.some((f) => f.id === standalone.fileId)).toBe(false);

    // Re-uploading identical bytes as expense_receipt is a quiet duplicate with zero ingestion events.
    const standaloneDup = await ingest(o.orgId, o.member, standaloneBytes, 'expense_receipt');
    expect(standaloneDup).toEqual({ fileId: standalone.fileId, duplicate: true });
    expect(await ingestedEventCount(o.orgId, standalone.fileId)).toBe(0);

    // 3. Reusing an existing 'upload' or 'email' invoice file via 'expense_receipt' succeeds cleanly without emitting a duplicate ingestion event.
    const uploadBytes = new TextEncoder().encode(`%PDF-1.4 inbox-upload-${randomUUID()}`);
    const existingUpload = await ingest(o.orgId, o.member, uploadBytes, 'upload');
    expect(await ingestedEventCount(o.orgId, existingUpload.fileId)).toBe(1);
    const recentAfterUpload = await rt.query<Array<{ id: string }>>(
      'kernel.files.recent',
      {},
      { actor: asMfa(o.member), orgId: o.orgId },
    );
    expect(recentAfterUpload.some((f) => f.id === existingUpload.fileId)).toBe(true);
    expect(recentAfterUpload.some((f) => f.id === standalone.fileId)).toBe(false);
    const reusedUpload = await ingest(o.orgId, o.member, uploadBytes, 'expense_receipt');
    expect(reusedUpload).toEqual({ fileId: existingUpload.fileId, duplicate: true });
    expect(await ingestedEventCount(o.orgId, existingUpload.fileId)).toBe(1);

    const emailBytes = new TextEncoder().encode(`%PDF-1.4 inbox-email-${randomUUID()}`);
    const existingEmail = await ingest(o.orgId, o.member, emailBytes, 'email');
    expect(await ingestedEventCount(o.orgId, existingEmail.fileId)).toBe(1);
    const reusedEmail = await ingest(o.orgId, o.member, emailBytes, 'expense_receipt');
    expect(reusedEmail).toEqual({ fileId: existingEmail.fileId, duplicate: true });
    expect(await ingestedEventCount(o.orgId, existingEmail.fileId)).toBe(1);

    // 4. Preserves isolation with agreement, eSign, import, and social files (both directions).
    const agreementBytes = new TextEncoder().encode(`%PDF-1.4 agreement-${randomUUID()}`);
    const agreementFile = await ingest(o.orgId, o.owner, agreementBytes, 'agreement');
    await expect(ingest(o.orgId, o.member, agreementBytes, 'expense_receipt')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });
    await expect(ingest(o.orgId, o.owner, standaloneBytes, 'agreement')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });

    const signBytes = new TextEncoder().encode(`%PDF-1.4 sign-${randomUUID()}`);
    const signFile = await ingest(o.orgId, o.owner, signBytes, 'sign_document');
    await expect(ingest(o.orgId, o.member, signBytes, 'expense_receipt')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });
    await expect(ingest(o.orgId, o.owner, standaloneBytes, 'sign_document')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });

    const socialBytes = new TextEncoder().encode(`%PDF-1.4 social-${randomUUID()}`);
    await ingest(o.orgId, o.member, socialBytes, 'social');
    await expect(ingest(o.orgId, o.member, socialBytes, 'expense_receipt')).rejects.toMatchObject({
      code: 'FILE_SOURCE_CONFLICT',
      status: 409,
    });

    // 5. Attaching standalone expense_receipt and reused upload/email files to expense_claim_line.receipt_file_id succeeds.
    const claim = await rt.execute<ExpenseClaimDetailView>(
      'finance.expense_claim.create',
      {
        partyId: o.employeePartyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-10-15',
        title: 'Chi phí taxi và hóa đơn đính kèm',
        deltaMode: 'payout_now',
        payoutAccount: '1111',
        lines: [
          {
            expenseDate: '2026-10-14',
            description: 'Vé taxi sân bay',
            expenseAccount: '6422',
            amountNet: '350000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'cash',
            receiptFileId: standalone.fileId,
          },
          {
            expenseDate: '2026-10-14',
            description: 'Hóa đơn khách sạn đã có trong hộp thư',
            expenseAccount: '6422',
            amountNet: '1000000',
            vatAmount: '100000',
            vatDeductible: true,
            paymentMethod: 'bank',
            invoiceNumber: '0000888',
            receiptFileId: reusedUpload.fileId,
          },
        ],
      },
      { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(claim.lines[0]?.receiptFileId).toBe(standalone.fileId);
    expect(claim.lines[1]?.receiptFileId).toBe(existingUpload.fileId);

    // 6. Non-receipt isolated files (agreement, sign_document) and cross-org receipt files cannot be attached to an expense claim.
    for (const badFileId of [agreementFile.fileId, signFile.fileId]) {
      await expect(
        rt.execute(
          'finance.expense_claim.create',
          {
            partyId: o.employeePartyId,
            kind: 'direct_reimbursement',
            claimDate: '2026-10-15',
            title: 'Attempt with isolated file',
            deltaMode: 'payout_now',
            payoutAccount: '1111',
            lines: [
              {
                expenseDate: '2026-10-14',
                description: 'Bad receipt link',
                expenseAccount: '6422',
                amountNet: '100000',
                vatAmount: '0',
                vatDeductible: false,
                paymentMethod: 'cash',
                receiptFileId: badFileId,
              },
            ],
          },
          { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND', status: 422 });
    }

    const otherOrgReceipt = await ingest(otherOrg.orgId, otherOrg.member, standaloneBytes, 'expense_receipt');
    await expect(
      rt.execute(
        'finance.expense_claim.create',
        {
          partyId: o.employeePartyId,
          kind: 'direct_reimbursement',
          claimDate: '2026-10-15',
          title: 'Cross-org file attempt',
          deltaMode: 'payout_now',
          payoutAccount: '1111',
          lines: [
            {
              expenseDate: '2026-10-14',
              description: 'Cross-org receipt',
              expenseAccount: '6422',
              amountNet: '100000',
              vatAmount: '0',
              vatDeductible: false,
              paymentMethod: 'cash',
              receiptFileId: otherOrgReceipt.fileId,
            },
          ],
        },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND', status: 422 });

    // 7. Promoting a standalone expense_receipt to a Finance Inbox document ('upload') for a non-default
    // legal entity persists upload_entity_id once so extraction lands in that entity's books, not the default entity.
    const branchEntity = await admin(async (c) =>
      (await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2)
         RETURNING id`,
        [o.orgId, o.owner],
      )).rows[0]!.id,
    );

      // Unpromoted expense_receipt cannot be mutated directly without the promotion setting, and is refused by Universal Intake.
      const unpromotedBytes = new TextEncoder().encode(`%PDF-1.4 unpromoted-receipt-${randomUUID()}`);
      const unpromotedReceipt = await ingest(o.orgId, o.member, unpromotedBytes, 'expense_receipt');
      await expect(
        admin((c) =>
          c.query('UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE id = $1', [
            unpromotedReceipt.fileId,
            branchEntity,
          ]),
        ),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      const intakeBatch = await rt.execute<{ id: string }>(
        'finance.intake.batch_create',
        { label: 'Receipt intake test', legalEntityId: branchEntity },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      await expect(
        rt.execute(
          'finance.intake.item_add',
          { batchId: intakeBatch.id, fileId: unpromotedReceipt.fileId },
          { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const promoted = await ingest(o.orgId, o.member, standaloneBytes, 'upload', 'application/pdf', branchEntity);
      expect(promoted).toEqual({ fileId: standalone.fileId, duplicate: false });
      expect(await ingestedEventCount(o.orgId, standalone.fileId)).toBe(1);
      const promotedFileRow = await admin(async (c) =>
        (await c.query<{ upload_entity_id: string | null }>(
          'SELECT upload_entity_id FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
          [o.orgId, standalone.fileId],
        )).rows[0],
      );
      expect(promotedFileRow?.upload_entity_id).toBe(branchEntity);

      // Once upload_entity_id is set, changing it again fails even with the promotion setting enabled.
      await expect(
        admin(async (c) => {
          await c.query('BEGIN');
          try {
            await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
            await c.query('UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE id = $1', [
              standalone.fileId,
              o.entity,
            ]);
            await c.query('COMMIT');
          } catch (err) {
            await c.query('ROLLBACK').catch(() => {});
            throw err;
          }
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      const promotedAgain = await ingest(o.orgId, o.member, standaloneBytes, 'upload', 'application/pdf', branchEntity);
      expect(promotedAgain).toEqual({ fileId: standalone.fileId, duplicate: true });
      expect(await ingestedEventCount(o.orgId, standalone.fileId)).toBe(1);

      // Promoted expense_receipt is accepted by Universal Intake and visible in batch_get for branchEntity.
      await rt.execute(
        'finance.intake.item_add',
        { batchId: intakeBatch.id, fileId: standalone.fileId },
        { actor: asMfa(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      const batchView = await rt.query<{ items: Array<{ fileId: string }> }>(
        'finance.intake.batch_get',
        { batchId: intakeBatch.id },
        { actor: asMfa(o.member), orgId: o.orgId },
      );
      expect(batchView.items.some((item) => item.fileId === standalone.fileId)).toBe(true);

      // Recording the first extraction lands in branchEntity (not the default entity).
      const directExtraction = await workerRt.execute<{ extractionId: string }>(
        'kernel.extraction.record',
        {
          fileId: standalone.fileId,
          method: 'pdf_text_ai',
          status: 'done',
          result: { kind: 'invoice' },
          checks: [],
          error: null,
          proposal: null,
        },
        { actor: WORKER, orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      const directExtractionEntity = await admin(async (c) =>
        (await c.query<{ legal_entity_id: string }>(
          'SELECT legal_entity_id FROM ludy_kernel.extraction WHERE org_id = $1 AND id = $2',
          [o.orgId, directExtraction.extractionId],
        )).rows[0]?.legal_entity_id,
      );
      expect(directExtractionEntity).toBe(branchEntity);

      // 8. A partner uploading the same bytes as an existing expense_receipt via a public document-request link
      // for a non-default entity attaches the file, persists upload_entity_id = branchEntity, emits kernel.file.ingested once,
      // and records the subsequent extraction in branchEntity.
      const publicBytes = new TextEncoder().encode(`%PDF-1.4 public-doc-req-receipt-${randomUUID()}`);
      const publicSha = sha256Hex(publicBytes);
      const publicReceipt = await ingest(o.orgId, o.member, publicBytes, 'expense_receipt');
      expect(await ingestedEventCount(o.orgId, publicReceipt.fileId)).toBe(0);
      const tokenHash = sha256Hex(new TextEncoder().encode(`doc-req-token-${randomUUID()}`));
      const { reqId, itemId } = await admin(async (c) => {
        const bankLineRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (
             org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description
           )
           VALUES ($1, $2, '1121', $3, 1, '2026-10-14', '-1500000', 'CK khach san Da Nang')
           RETURNING id`,
          [o.orgId, branchEntity, randomUUID()],
        );
        const bankLineId = bankLineRes.rows[0]!.id;
        const reqRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.document_request (
             org_id, legal_entity_id, recipient_name, channel, status, due_date,
             link_token_hash, link_expires_at, link_issued_by, created_by
           )
           VALUES ($1, $2, 'Khách sạn Đà Nẵng', 'link', 'sent', '2026-10-30', $3, now() + interval '7 days', $4, $4)
           RETURNING id`,
          [o.orgId, branchEntity, tokenHash, o.owner],
        );
        const reqId = reqRes.rows[0]!.id;
        const itemRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.document_request_item (org_id, legal_entity_id, request_id, bank_line_id, status)
           VALUES ($1, $2, $3, $4, 'pending')
           RETURNING id`,
          [o.orgId, branchEntity, reqId, bankLineId],
        );
        return { reqId, itemId: itemRes.rows[0]!.id };
      });
      const publicUploadRes = await pool.query<{ res: { status: string; uploadCount: number } }>(
        `SELECT ludy_finance.document_request_public_record_upload($1, $2::uuid, 'hotel.pdf', 'application/pdf', $3::int, $4, $5, $6) AS res`,
        [tokenHash, itemId, publicBytes.byteLength, publicSha, `org/${o.orgId}/${publicSha}`, `content:${publicSha}`],
      );
      expect(publicUploadRes.rows[0]?.res).toMatchObject({ status: 'ok', uploadCount: 1 });
      expect(await ingestedEventCount(o.orgId, publicReceipt.fileId)).toBe(1);
      const itemAfter = await admin(async (c) =>
        (await c.query<{ status: string; received_file_ids: string[] }>(
          'SELECT status, received_file_ids FROM ludy_finance.document_request_item WHERE org_id = $1 AND request_id = $2 AND id = $3',
          [o.orgId, reqId, itemId],
        )).rows[0],
      );
      expect(itemAfter).toEqual({ status: 'received', received_file_ids: [publicReceipt.fileId] });
      const publicFileRow = await admin(async (c) =>
        (await c.query<{ upload_entity_id: string | null }>(
          'SELECT upload_entity_id FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
          [o.orgId, publicReceipt.fileId],
        )).rows[0],
      );
      expect(publicFileRow?.upload_entity_id).toBe(branchEntity);

      const publicExtraction = await workerRt.execute<{ extractionId: string }>(
        'kernel.extraction.record',
        {
          fileId: publicReceipt.fileId,
          method: 'pdf_text_ai',
          status: 'done',
          result: { kind: 'invoice' },
          checks: [],
          error: null,
          proposal: null,
        },
        { actor: WORKER, orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      const publicExtractionEntity = await admin(async (c) =>
        (await c.query<{ legal_entity_id: string }>(
          'SELECT legal_entity_id FROM ludy_kernel.extraction WHERE org_id = $1 AND id = $2',
          [o.orgId, publicExtraction.extractionId],
        )).rows[0]?.legal_entity_id,
      );
      expect(publicExtractionEntity).toBe(branchEntity);

      // 9. Cross-entity le_scope RLS regression guards (#13193):
      // An Entity-B-scoped member sees 0 extraction/activity rows belonging to Entity A (branchEntity / o.entity).
      // Monotonic promoted_at on org-wide ludy_kernel.file prevents both cross-entity double-emission and
      // cross-entity upload_entity_id hijacking past promotion.
      const entityB = await admin(async (c) =>
        (await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh Hà Nội', 'branch', $2)
           RETURNING id`,
          [o.orgId, o.owner],
        )).rows[0]!.id,
      );
      const memberB = await identity('entity-b-member');
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
          [o.orgId, memberB],
        );
        await c.query(
          `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
           VALUES ($1, $2, 'external_accountant', $3, $4)`,
          [o.orgId, memberB, entityB, o.owner],
        );
      });

      const asEntityB = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(memberB, o.orgId)]);
          const res = await fn(c);
          await c.query('COMMIT');
          return res;
        } catch (err) {
          await c.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          c.release();
        }
      };

      const fileReceivedActivityCount = (fileId: string) =>
        admin(async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                `SELECT count(*)::text AS n
                 FROM ludy_kernel.activity
                 WHERE org_id = $1 AND record_type = 'kernel.file' AND record_id = $2 AND kind = 'file.received'`,
                [o.orgId, fileId],
              )
            ).rows[0]?.n ?? '0',
          ),
        );

      // 9a. Entity B sees 0 extraction/activity rows for Entity A's publicReceipt, yet re-uploading the same bytes
      // as a document returns duplicate=true, emits 0 additional kernel.file.ingested events, and inserts 0 file.received rows.
      const hiddenVisibilityCheck = await asEntityB(async (c) => {
        const ext = await c.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2',
          [o.orgId, publicReceipt.fileId],
        );
        const act = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n
           FROM ludy_kernel.activity
           WHERE org_id = $1 AND record_type = 'kernel.file' AND record_id = $2 AND kind = 'file.received'`,
          [o.orgId, publicReceipt.fileId],
        );
        return { ext: Number(ext.rows[0]?.n ?? '0'), act: Number(act.rows[0]?.n ?? '0') };
      });
      expect(hiddenVisibilityCheck).toEqual({ ext: 0, act: 0 });
      expect(await fileReceivedActivityCount(publicReceipt.fileId)).toBe(1);

      const entityBReuploadOmitted = await ingest(o.orgId, memberB, publicBytes, 'upload', 'application/pdf');
      expect(entityBReuploadOmitted).toEqual({ fileId: publicReceipt.fileId, duplicate: true });
      const entityBReuploadScoped = await ingest(o.orgId, memberB, publicBytes, 'upload', 'application/pdf', entityB);
      expect(entityBReuploadScoped).toEqual({ fileId: publicReceipt.fileId, duplicate: true });
      expect(await ingestedEventCount(o.orgId, publicReceipt.fileId)).toBe(1);
      expect(await fileReceivedActivityCount(publicReceipt.fileId)).toBe(1);

      // 9b. Entity B attempting to set upload_entity_id = entityB (with ludy.file_promotion_entity_set = '1') on an
      // expense_receipt or social file already promoted & extracted in Entity A (with upload_entity_id IS NULL) is
      // rejected with LEGAL_ENTITY_IMMUTABLE, and clearing promoted_at is rejected with FILE_PROMOTION_IMMUTABLE.
      for (const [label, source, mime] of [
        ['expense_receipt', 'expense_receipt', 'application/pdf'],
        ['social', 'social', 'image/png'],
      ] as const) {
        const rawBytes = new TextEncoder().encode(`%PDF-1.4 null-entity-promoted-${label}-${randomUUID()}`);
        const initial = await ingest(o.orgId, o.member, rawBytes, source, mime);
        const firstPromo = await ingest(o.orgId, o.member, rawBytes, 'upload', mime);
        expect(firstPromo).toEqual({ fileId: initial.fileId, duplicate: false });

        await workerRt.execute<{ extractionId: string }>(
          'kernel.extraction.record',
          {
            fileId: initial.fileId,
            method: 'pdf_text_ai',
            status: 'done',
            result: { kind: 'invoice' },
            checks: [],
            error: null,
            proposal: null,
          },
          { actor: WORKER, orgId: o.orgId, idempotencyKey: randomUUID() },
        );

        // Confirm Entity B cannot see the extraction under le_scope, and upload_entity_id is NULL while promoted_at is set.
        const extSeenByB = await asEntityB(async (c) =>
          Number(
            (
              await c.query<{ n: string }>(
                'SELECT count(*)::text AS n FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2',
                [o.orgId, initial.fileId],
              )
            ).rows[0]?.n ?? '0',
          ),
        );
        expect(extSeenByB).toBe(0);

        await expect(
          asEntityB(async (c) => {
            await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
            await c.query('UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE org_id = $1 AND id = $3', [
              o.orgId,
              entityB,
              initial.fileId,
            ]);
          }),
        ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

        await expect(
          asEntityB(async (c) => {
            await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
            await c.query(
              'UPDATE ludy_kernel.file SET upload_entity_id = $2, promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $3',
              [o.orgId, entityB, initial.fileId],
            );
          }),
        ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

        await expect(
          asEntityB(async (c) => {
            await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
            await c.query('UPDATE ludy_kernel.file SET promoted_at = NULL WHERE org_id = $1 AND id = $2', [
              o.orgId,
              initial.fileId,
            ]);
          }),
        ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

        const rowAfter = await admin(async (c) =>
          (
            await c.query<{ upload_entity_id: string | null; promoted_at: Date | null }>(
              'SELECT upload_entity_id, promoted_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
              [o.orgId, initial.fileId],
            )
          ).rows[0],
        );
        expect(rowAfter?.upload_entity_id).toBeNull();
        expect(rowAfter?.promoted_at).toBeInstanceOf(Date);
      }

      // Direct INSERT with a pre-set promoted_at is also refused by the trigger.
      const prePromotedSha = sha256Hex(new TextEncoder().encode(`pre-promoted-${randomUUID()}`));
      await expect(
        admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, promoted_at)
             VALUES ($1, $2, $3, $4, 'fake.pdf', 'application/pdf', 100, 'expense_receipt', pg_catalog.now())`,
            [o.orgId, prePromotedSha, `org/${o.orgId}/${prePromotedSha}`, `content:${prePromotedSha}`],
          ),
        ),
      ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);
    } finally {
      await workerPool.end();
    }
  });
});
