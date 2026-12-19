// SPDX-License-Identifier: AGPL-3.0-only
// Standalone TK 141 Employee Advances & Multi-line Expense Claims (#10102, Wave 5C-B1; Refs #10099) on PostgreSQL 17:
// - Zero ludy_hr dependency (uses ludy_kernel.party only).
// - Full R3 proposal lifecycle (create -> kernel.proposal.request -> kernel.proposal.approve) under lockBooks.
// - Advance disbursement (Nợ 141 / Có 111*/112*), settlement with refund_now / payout_now / keep_open,
//   direct out-of-pocket reimbursement, 5M VND non-cash VAT gate, deterministic PII-free ly_flags, and tenant isolation.
import { randomUUID } from 'node:crypto';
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
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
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
            expenseAccount: '6428',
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

    // 4. Approve settlement -> posts settlement JE (Nợ 6428 3M, Nợ 1331 300k / Có 141 3.3M) + receipt voucher (Nợ 1111 1.7M / Có 141 1.7M).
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
            expenseAccount: '6428',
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
});
