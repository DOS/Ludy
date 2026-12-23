// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for issue #11958: Decree 441/2026/ND-CP CIT non-cash payment exceptions separated from VAT checks
// in finance.tax_risk_audit.period under caller RLS and legal_entity isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  readCitDecree441Candidates,
  type TaxRiskAuditReport,
} from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CIT Decree 441/2026/ND-CP non-cash exceptions separated from VAT checks (#11958)', () => {
  const dbName = `ludy_test_decree_441_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let member = '';
  let otherOwner = '';
  let companyEntity = '';
  let householdEntity = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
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
      email: `${name}-${randomUUID().slice(0, 8)}@decree441.test`,
      name: null,
    });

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

    owner = await person('owner');
    member = await person('member');
    otherOwner = await person('other-owner');
    const created = await createOrg(rt, asUser(owner), 'Decree 441 Test Co', randomUUID());
    orgId = created.orgId;
    const other = await createOrg(rt, asUser(otherOwner), 'Isolated Tenant Co', randomUUID());
    otherOrgId = other.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, member],
      );
      companyEntity = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      householdEntity = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Ho Kinh Doanh Test', 'household', $3)`,
        [orgId, householdEntity, owner],
      );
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

  it('flags same-day 3M + 2.5M individual cash purchases and cash payroll under Decree 441 separately from VAT checks', async () => {
    const farmerPartyId = randomUUID();
    const corpVendorId = randomUUID();
    const employeePartyId = randomUUID();
    const individualDocSellerId = randomUUID();
    const bankPaidSellerId = randomUUID();
    const splitDocSellerId = randomUUID();
    const cv1Id = randomUUID();
    const cv2Id = randomUUID();
    const payrollVoucherId = randomUUID();
    const pitRemitVoucherId = randomUUID();
    const insuranceVoucherId = randomUUID();
    const advanceVoucherId = randomUUID();
    const loanVoucherId = randomUUID();
    const refundVoucherId = randomUUID();
    const indPurchaseDocId = randomUUID();
    const indSettle331VoucherId = randomUUID();
    const bankPaidDocId = randomUUID();
    const splitDoc1Id = randomUUID();
    const splitDoc2Id = randomUUID();
    const splitSettle331VoucherId = randomUUID();
    const vatDocId = randomUUID();
    const cv2025Id = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const postVoucherJe = async (voucherId: string, date: string, desc: string, debitAcct: string, amount: string) => {
          const jeId = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $3, $4, 'finance.cash_voucher', $5, $6)`,
            [orgId, jeId, date, desc, voucherId, companyEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
             VALUES ($1, $2, 1, $3, $4, '0'),
                    ($1, $2, 2, '1111', '0', $4)`,
            [orgId, jeId, debitAcct, amount],
          );
        };

        // Individual agricultural producers & employees (kind = 'person')
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
           VALUES ($1, $2, 'person', 'Nguyen Van Nong Dan'),
                  ($1, $3, 'person', 'Tran Van Nhan Vien'),
                  ($1, $4, 'person', 'Ho Kinh Doanh Rau Cu'),
                  ($1, $5, 'person', 'Ho Kinh Doanh Bank Paid'),
                  ($1, $6, 'person', 'Ho Kinh Doanh Tra Gop 331')`,
          [orgId, farmerPartyId, employeePartyId, individualDocSellerId, bankPaidSellerId, splitDocSellerId],
        );
        // Corporate supplier with MST for VAT non-cash test
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
           VALUES ($1, $2, 'organization', 'Cong ty TNHH Vat Tu ABC', '0101234567')`,
          [orgId, corpVendorId],
        );

        // Two same-day cash vouchers (3,000,000 + 2,500,000 = 5,500,000 VND) to the same individual seller in 2026-12
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES
             ($1, $2, $3, 'cash_payment', 1, '2026-12-15', '1111', $4, 'Thu mua nong san bang ke 01/TNDN dot 1', '3000000', $5),
             ($1, $6, $3, 'cash_payment', 2, '2026-12-15', '1111', $4, 'Thu mua nong san bang ke 01/TNDN dot 2', '2500000', $5)`,
          [orgId, cv1Id, companyEntity, farmerPartyId, owner, cv2Id],
        );
        await postVoucherJe(cv1Id, '2026-12-15', 'Thu mua nong san dot 1', '152', '3000000');
        await postVoucherJe(cv2Id, '2026-12-15', 'Thu mua nong san dot 2', '152', '2500000');

        // Cash salary payment voucher touching TK 334 in 2026-12
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, person_name, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 3, '2026-12-25', '1111', 'Le Thi Nhan Vien', 'Chi luong thang 12 bang tien mat', '7500000', $4)`,
          [orgId, payrollVoucherId, companyEntity, owner],
        );
        await postVoucherJe(payrollVoucherId, '2026-12-25', 'Chi luong thang 12', '334', '7500000');

        // Manual PIT remittance voucher (Dr 3335) with "tiền lương" in description must NOT be flagged as cash salary
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 11, '2026-12-25', '1111', 'Nộp thuế TNCN từ tiền lương tháng 12', '4000000', $4)`,
          [orgId, pitRemitVoucherId, companyEntity, owner],
        );
        await postVoucherJe(pitRemitVoucherId, '2026-12-25', 'Nop thue TNCN', '3335', '4000000');

        // BHXH insurance remittance (Dr 3383) must NOT be flagged as payroll or purchase
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 4, '2026-12-26', '1111', $4, 'Nop BHXH thang 12', '6000000', $5)`,
          [orgId, insuranceVoucherId, companyEntity, employeePartyId, owner],
        );
        await postVoucherJe(insuranceVoucherId, '2026-12-26', 'Nop BHXH thang 12', '3383', '6000000');

        // Employee advance (TK 141) to person must NOT be misclassified as agricultural/01-TNDN purchase
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 5, '2026-12-26', '1111', $4, 'Tam ung cong tac nhan vien', '6000000', $5)`,
          [orgId, advanceVoucherId, companyEntity, employeePartyId, owner],
        );
        await postVoucherJe(advanceVoucherId, '2026-12-26', 'Tam ung cong tac', '141', '6000000');

        // Loan repayment (3411) and customer refund (131) to person must NOT be flagged as purchases
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES
             ($1, $2, $3, 'cash_payment', 6, '2026-12-26', '1111', $4, 'Tra no vay ca nhan', '8000000', $5),
             ($1, $6, $3, 'cash_payment', 7, '2026-12-26', '1111', $4, 'Hoan tien khach hang', '7000000', $5)`,
          [orgId, loanVoucherId, companyEntity, employeePartyId, owner, refundVoucherId],
        );
        await postVoucherJe(loanVoucherId, '2026-12-26', 'Tra no vay ca nhan', '3411', '8000000');
        await postVoucherJe(refundVoucherId, '2026-12-26', 'Hoan tien khach hang', '131', '7000000');

        // 6M individual purchase_document with withdrawn bank mark (paid_by_bank -> cleared) + its 6M Dr 331 cash voucher:
        // must be counted ONCE (6M) rather than hidden by stale paid_by_bank or double-counted as 12M!
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, payment_method, created_by
           ) VALUES (
             $1, $2, $3, 'purchase', $4, '', '', '2026-12-20',
             'VND', '6000000', '0', '6000000', 'TM', $5
           )`,
          [orgId, indPurchaseDocId, companyEntity, individualDocSellerId, owner],
        );
        const indDocJeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-20', 'Mua rau cu bang ke 01/TNDN', 'finance.purchase_document', $3, $4)`,
          [orgId, indDocJeId, indPurchaseDocId, companyEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '152', '6000000', '0'),
                  ($1, $2, 2, '331', '0', '6000000')`,
          [orgId, indDocJeId],
        );
        await c.query(
          `INSERT INTO ludy_finance.input_vat_check (org_id, id, legal_entity_id, document_id, outcome, marked_by, created_at)
           VALUES ($1, $2, $3, $4, 'paid_by_bank', $5, '2026-12-21T01:00:00Z'),
                  ($1, $6, $3, $4, 'cleared', $5, '2026-12-21T02:00:00Z')`,
          [orgId, randomUUID(), companyEntity, indPurchaseDocId, owner, randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 8, '2026-12-20', '1111', $4, 'Thanh toan tien mat cong no rau cu', '6000000', $5)`,
          [orgId, indSettle331VoucherId, companyEntity, individualDocSellerId, owner],
        );
        await postVoucherJe(indSettle331VoucherId, '2026-12-20', 'Thanh toan cong no 331', '331', '6000000');

        // 6M individual purchase_document with TM/CK marked paid_by_bank -> NOT flagged as cash purchase
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, payment_method, created_by
           ) VALUES (
             $1, $2, $3, 'purchase', $4, '', '', '2026-12-19',
             'VND', '6000000', '0', '6000000', 'TM/CK', $5
           )`,
          [orgId, bankPaidDocId, companyEntity, bankPaidSellerId, owner],
        );
        const bankPaidDocJeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-19', 'Mua hang da chuyen khoan', 'finance.purchase_document', $3, $4)`,
          [orgId, bankPaidDocJeId, bankPaidDocId, companyEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '152', '6000000', '0'),
                  ($1, $2, 2, '331', '0', '6000000')`,
          [orgId, bankPaidDocJeId],
        );
        await c.query(
          `INSERT INTO ludy_finance.input_vat_check (org_id, id, legal_entity_id, document_id, outcome, marked_by, created_at)
           VALUES ($1, $2, $3, $4, 'paid_by_bank', $5, '2026-12-20T01:00:00Z')`,
          [orgId, randomUUID(), companyEntity, bankPaidDocId, owner],
        );

        // Two 3M purchase_documents on different days (neither flagged) + one 6M Dr 331 cash voucher -> 6M voucher IS flagged
        for (const [docId, docDate, invNo] of [
          [splitDoc1Id, '2026-12-10', 'BK-01'],
          [splitDoc2Id, '2026-12-11', 'BK-02'],
        ] as const) {
          await c.query(
            `INSERT INTO ludy_finance.purchase_document (
               org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
               currency, subtotal, vat_amount, total, payment_method, created_by
             ) VALUES (
               $1, $2, $3, 'purchase', $4, '', $5, $6,
               'VND', '3000000', '0', '3000000', 'TM', $7
             )`,
            [orgId, docId, companyEntity, splitDocSellerId, invNo, docDate, owner],
          );
          const jeId = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $3, 'Mua hang 3M', 'finance.purchase_document', $4, $5)`,
            [orgId, jeId, docDate, docId, companyEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
             VALUES ($1, $2, 1, '152', '3000000', '0'),
                    ($1, $2, 2, '331', '0', '3000000')`,
            [orgId, jeId],
          );
        }
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 12, '2026-12-12', '1111', $4, 'Chi tien mat thanh toan cong no 2 don 3M', '6000000', $5)`,
          [orgId, splitSettle331VoucherId, companyEntity, splitDocSellerId, owner],
        );
        await postVoucherJe(splitSettle331VoucherId, '2026-12-12', 'Thanh toan cong no 331 6M', '331', '6000000');

        // Corporate VAT purchase invoice >= 5M paid in cash -> triggers Pair 6 VAT non-cash check
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, payment_method, created_by
           ) VALUES (
             $1, $2, $3, 'purchase', $4, '1C26TAA', '0000101', '2026-12-18',
             'VND', '6000000', '600000', '6600000', 'TM', $5
           )`,
          [orgId, vatDocId, companyEntity, corpVendorId, owner],
        );
        const vatDocJeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-18', 'Mua vat tu VAT', 'finance.purchase_document', $3, $4)`,
          [orgId, vatDocJeId, vatDocId, companyEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '642', '6000000', '0'),
                  ($1, $2, 2, '1331', '600000', '0'),
                  ($1, $2, 3, '331', '0', '6600000')`,
          [orgId, vatDocJeId],
        );

        // Pre-2026 cash voucher must NOT trigger Decree 441
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES
             ($1, $2, $3, 'cash_payment', 10, '2025-12-15', '1111', $4, 'Thu mua nong san 2025', '6000000', $5)`,
          [orgId, cv2025Id, companyEntity, farmerPartyId, owner],
        );
        await postVoucherJe(cv2025Id, '2025-12-15', 'Thu mua nong san 2025', '152', '6000000');

        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const report2026 = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: companyEntity },
      { actor: asUser(owner), orgId },
    );

    // Pair 6 keeps VAT input-deduction check intact with Decree 181/2025 citation
    // (2 unchecked >= 5M cash docs: corp VAT doc 6.6M + individual doc 6M whose paid_by_bank mark was cleared)
    const p6 = report2026.pairs.find((p) => p.key === 'cash_threshold_unusual');
    const vatFinding = p6?.findings.find((f) => f.code === 'non_cash_invoice_unchecked');
    expect(vatFinding).toMatchObject({
      pair: 'cash_threshold_unusual',
      severity: 'high',
      hardBlocker: true,
      count: 2,
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
    });

    // Pair 7 surfaces distinct CIT Decree 441 findings for accountant verification:
    // 2 same-day cash vouchers (3M + 2.5M = 5.5M) + 1 01/TNDN purchase doc with withdrawn bank mark (6M, NOT doubled by its 331 voucher)
    // + 1 uncovered 6M Dr 331 cash voucher settling two 3M docs from different days = 4 items, 17.5M (bank-paid 6M doc excluded)
    const p7 = report2026.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 4,
      amount: '17500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });
    expect(p7?.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: '7500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });

    // Per-candidate details for checklist drawer and CSV export (#12020)
    expect(report2026.decree441Candidates).toHaveLength(5);
    expect(report2026.decree441Candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'cash_voucher',
          reference: 'PC00001',
          transactionDate: '2026-12-15',
          counterparty: 'Nguyen Van Nong Dan',
          amount: '3000000',
          groupDayTotal: '5500000',
          category: 'agricultural_or_01_tndn_cash_purchase',
          triggerReason: 'same_day_total',
        }),
        expect.objectContaining({
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'cash_voucher',
          reference: 'PC00002',
          transactionDate: '2026-12-15',
          counterparty: 'Nguyen Van Nong Dan',
          amount: '2500000',
          groupDayTotal: '5500000',
          category: 'agricultural_or_01_tndn_cash_purchase',
          triggerReason: 'same_day_total',
        }),
        expect.objectContaining({
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'purchase_document',
          reference: '01/TNDN',
          transactionDate: '2026-12-20',
          counterparty: 'Ho Kinh Doanh Rau Cu',
          amount: '6000000',
          category: 'agricultural_or_01_tndn_cash_purchase',
        }),
        expect.objectContaining({
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'cash_voucher',
          reference: 'PC00010',
          transactionDate: '2026-12-12',
          counterparty: 'Ho Kinh Doanh Tra Gop 331',
          amount: '6000000',
          category: 'agricultural_or_01_tndn_cash_purchase',
          triggerReason: 'single',
        }),
        expect.objectContaining({
          findingCode: 'cit_decree441_cash_payroll_review',
          sourceKind: 'cash_voucher',
          reference: 'PC00003',
          transactionDate: '2026-12-25',
          counterparty: 'Le Thi Nhan Vien',
          amount: '7500000',
          category: 'difficult_area_cash_payroll_bonus',
          triggerReason: 'cash_payroll_bonus',
        }),
      ]),
    );

    // Pre-2026 period does not trigger Decree 441 CIT findings
    const report2025 = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2025-12', legalEntityId: companyEntity },
      { actor: asUser(owner), orgId },
    );
    const p72025 = report2025.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p72025?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toBeUndefined();
    expect(p72025?.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toBeUndefined();
    expect(report2025.decree441Candidates).toBeUndefined();

    // Household entity marks Pair 7 not_applicable
    const householdReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: householdEntity },
      { actor: asUser(owner), orgId },
    );
    expect(householdReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.status).toBe('not_applicable');
    expect(householdReport.decree441Candidates).toBeUndefined();

    // Tenant RLS isolation: other org sees zero Decree 441 findings
    const otherReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12' },
      { actor: asUser(otherOwner), orgId: otherOrgId },
    );
    expect(otherReport.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toBeUndefined();
    expect(otherReport.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toBeUndefined();
    expect(otherReport.decree441Candidates).toBeUndefined();
  });

  it('scopes Dr 331 cash voucher dedup to settled documents and never lets Day 20 unpaid purchase doc swallow Day 5 prior-month AP cash voucher (#12060)', async () => {
    const dedupEntity = randomUUID();
    const priorApSellerId = randomUUID();
    const explicitLinkSellerId = randomUUID();
    const novDocPriorId = randomUUID();
    const novDocExplicitId = randomUUID();
    const day20UnpaidDocId = randomUUID();
    const day02UnpaidDocId = randomUUID();
    const day05CashVoucherId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Cong ty AP Dedup Test', 'company', $3)`,
          [orgId, dedupEntity, owner],
        );
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
           VALUES ($1, $2, 'person', 'Ho Kinh Doanh Prior AP'),
                  ($1, $3, 'person', 'Ho Kinh Doanh Explicit Link')`,
          [orgId, priorApSellerId, explicitLinkSellerId],
        );

        const seedPurchaseDoc = async (docId: string, partyId: string, date: string, invNo: string, amount: string) => {
          await c.query(
            `INSERT INTO ludy_finance.purchase_document (
               org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
               currency, subtotal, vat_amount, total, payment_method, created_by
             ) VALUES (
               $1, $2, $3, 'purchase', $4, '', $5, $6::date,
               'VND', $7, '0', $7, 'TM', $8
             )`,
            [orgId, docId, dedupEntity, partyId, invNo, date, amount, owner],
          );
          const jeId = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $3::date, 'Mua hang AP 331', 'finance.purchase_document', $4, $5)`,
            [orgId, jeId, date, docId, dedupEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 1, '152', $3, '0', NULL, $4),
                    ($1, $2, 2, '331', '0', $3, $5, $4)`,
            [orgId, jeId, amount, dedupEntity, partyId],
          );
        };

        // Scenario A: Prior-month (Oct 2026) unpaid AP doc (6M) + Nov 5 unlinked Dr 331 cash voucher (6M)
        // + Nov 20 unpaid purchase doc (6M) from the SAME supplier.
        await seedPurchaseDoc(novDocPriorId, priorApSellerId, '2026-10-25', 'PRIOR-01', '6000000');
        await seedPurchaseDoc(day20UnpaidDocId, priorApSellerId, '2026-11-20', 'NOV-20', '6000000');

        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 501, '2026-11-05', '1111', $4, 'Chi tien mat tra no ky truoc', '6000000', $5)`,
          [orgId, day05CashVoucherId, dedupEntity, priorApSellerId, owner],
        );
        const day05JeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-11-05', 'Tra no 331 ky truoc', 'finance.cash_voucher', $3, $4)`,
          [orgId, day05JeId, day05CashVoucherId, dedupEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', '6000000', '0', $3, $4),
                  ($1, $2, 2, '1111', '0', '6000000', NULL, $4)`,
          [orgId, day05JeId, priorApSellerId, dedupEntity],
        );

        // Scenario B: Prior-month (Oct 2026) unpaid AP doc (6M) + Nov 2 unpaid purchase doc (6M) from the SAME supplier,
        // plus a Nov 5 cash voucher explicitly allocated via proposal.payload.invoiceAllocations to the Oct doc.
        await seedPurchaseDoc(novDocExplicitId, explicitLinkSellerId, '2026-10-20', 'PRIOR-02', '6000000');
        await seedPurchaseDoc(day02UnpaidDocId, explicitLinkSellerId, '2026-11-02', 'NOV-02', '6000000');

        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Post the Scenario B cash voucher through the real proposal + approval write path with explicit invoiceAllocations
    // targeting the Oct prior-month doc so it must NOT swallow the earlier Nov 2 unpaid doc.
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2026-11-05',
          cashAccount: '1111',
          partyId: explicitLinkSellerId,
          description: 'Chi tien mat tra hoa don thang 10',
          lines: [{ account: '331', amount: '6000000' }],
          invoiceAllocations: [{ documentId: novDocExplicitId, amount: '6000000' }],
          legalEntityId: dedupEntity,
        },
      },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    const detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: req.proposalId },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: detail.revision },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const reportNov = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-11', legalEntityId: dedupEntity },
      { actor: asUser(owner), orgId },
    );
    const p7Nov = reportNov.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    // Scenario A: Day 5 voucher (6M) + Day 20 unpaid doc (6M) = 2 items (12M).
    // Scenario B: Day 5 voucher explicitly allocated to Oct doc (6M) + Day 2 unpaid doc (6M) = 2 items (12M).
    // Combined: 4 items, 24,000,000 VND.
    expect(p7Nov?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 4,
      amount: '24000000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });
    expect(reportNov.decree441Scan).toEqual({
      vouchersScanned: 2,
      purchaseDocumentsScanned: 2,
      vouchersTruncated: false,
      purchaseDocumentsTruncated: false,
      truncated: false,
    });
  });

  it('paginates periods with >1,000 cash vouchers and >1,000 purchase documents and reports explicit truncation on hardCap (#12060)', async () => {
    const paginationEntity = randomUUID();
    const bulkCorpVendorId = randomUUID();
    const page1FarmerId = randomUUID();
    const page2FarmerId = randomUUID();
    const page2DocSellerId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Cong ty Pagination Test', 'company', $3)`,
          [orgId, paginationEntity, owner],
        );
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
           VALUES ($1, $2, 'organization', 'Cong Ty Van Phong Pham Bulk'),
                  ($1, $3, 'person', 'Nguyen Van Page 1'),
                  ($1, $4, 'person', 'Tran Thi Page 2'),
                  ($1, $5, 'person', 'Ho Kinh Doanh Bulk Doc')`,
          [orgId, bulkCorpVendorId, page1FarmerId, page2FarmerId, page2DocSellerId],
        );

        // Seed 1,003 non-candidate cash vouchers on 2026-12-02..2026-12-25 plus:
        // - 2 same-day agricultural vouchers (3M + 2.5M = 5.5M) on 2026-12-01 (Page 1)
        // - 2 same-day agricultural vouchers (3M + 2.5M = 5.5M) on 2026-12-28 (Page 2, beyond row 1,000!)
        // Total = 1,007 cash vouchers in 2026-12 on paginationEntity.
        // Insert sequentially (cash_voucher -> journal_entry -> journal_line) with explicit numeric casts so
        // journal_line_entry_open sees every parent journal_entry and UNION ALL stays strictly numeric.
        const bulkVoucherCount = 1003;
        const bulkVoucherIds: string[] = [];
        const bulkVoucherEntryIds: string[] = [];
        const bulkVoucherNums: number[] = [];
        const bulkVoucherDates: string[] = [];
        for (let i = 0; i < bulkVoucherCount; i += 1) {
          bulkVoucherIds.push(randomUUID());
          bulkVoucherEntryIds.push(randomUUID());
          bulkVoucherNums.push(1001 + i);
          const day = String(2 + (i % 24)).padStart(2, '0');
          bulkVoucherDates.push(`2026-12-${day}`);
        }
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           )
           SELECT
             $1::uuid, t.voucher_id, $2::uuid, 'cash_payment', t.num, t.v_date, '1111', $3::uuid, 'Chi phi van phong nho', '10000'::numeric, $4::uuid
           FROM UNNEST($5::uuid[], $6::int[], $7::date[]) AS t(voucher_id, num, v_date)`,
          [orgId, paginationEntity, bulkCorpVendorId, owner, bulkVoucherIds, bulkVoucherNums, bulkVoucherDates],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           )
           SELECT
             $1::uuid, t.entry_id, t.v_date, 'Chi phi van phong nho', 'finance.cash_voucher', t.voucher_id, $2::uuid
           FROM UNNEST($3::uuid[], $4::uuid[], $5::date[]) AS t(voucher_id, entry_id, v_date)`,
          [orgId, paginationEntity, bulkVoucherIds, bulkVoucherEntryIds, bulkVoucherDates],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           SELECT $1::uuid, entry_id, 1, '642', '10000'::numeric, '0'::numeric, $2::uuid
           FROM UNNEST($3::uuid[]) AS t(entry_id)
           UNION ALL
           SELECT $1::uuid, entry_id, 2, '1111', '0'::numeric, '10000'::numeric, $2::uuid
           FROM UNNEST($3::uuid[]) AS t(entry_id)`,
          [orgId, paginationEntity, bulkVoucherEntryIds],
        );

        const seedCashPurchaseVoucher = async (num: number, date: string, partyId: string, amount: string) => {
          const vId = randomUUID();
          const jeId = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.cash_voucher (
               org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
             ) VALUES ($1, $2, $3, 'cash_payment', $4, $5::date, '1111', $6, 'Thu mua nong san 01/TNDN', $7, $8)`,
            [orgId, vId, paginationEntity, num, date, partyId, amount, owner],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $3::date, 'Thu mua nong san', 'finance.cash_voucher', $4, $5)`,
            [orgId, jeId, date, vId, paginationEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
             VALUES ($1, $2, 1, '152', $3, '0', $4),
                    ($1, $2, 2, '1111', '0', $3, $4)`,
            [orgId, jeId, amount, paginationEntity],
          );
        };

        await seedCashPurchaseVoucher(2101, '2026-12-01', page1FarmerId, '3000000');
        await seedCashPurchaseVoucher(2102, '2026-12-01', page1FarmerId, '2500000');
        await seedCashPurchaseVoucher(2103, '2026-12-28', page2FarmerId, '3000000');
        await seedCashPurchaseVoucher(2104, '2026-12-28', page2FarmerId, '2500000');

        // Seed 1,003 small (<5M) individual purchase documents on 2026-12-02..2026-12-25 plus
        // 2 same-day split purchase documents (3M + 2.5M = 5.5M) on 2026-12-28 (Page 2, beyond row 1,000!),
        // each with its required posted journal_entry and balanced journal_line rows before COMMIT.
        // Total = 1,005 candidate purchase documents in 2026-12 on paginationEntity.
        const bulkDocIds: string[] = [];
        const bulkDocEntryIds: string[] = [];
        const bulkDocInvNos: string[] = [];
        const bulkDocDates: string[] = [];
        const bulkDocAmounts: string[] = [];
        for (let i = 0; i < bulkVoucherCount; i += 1) {
          bulkDocIds.push(randomUUID());
          bulkDocEntryIds.push(randomUUID());
          bulkDocInvNos.push(`BULK-${i + 1}`);
          const day = String(2 + (i % 24)).padStart(2, '0');
          bulkDocDates.push(`2026-12-${day}`);
          bulkDocAmounts.push('10000');
        }
        bulkDocIds.push(randomUUID(), randomUUID());
        bulkDocEntryIds.push(randomUUID(), randomUUID());
        bulkDocInvNos.push('SPLIT-1', 'SPLIT-2');
        bulkDocDates.push('2026-12-28', '2026-12-28');
        bulkDocAmounts.push('3000000', '2500000');

        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, payment_method, created_by
           )
           SELECT
             $1::uuid, t.doc_id, $2::uuid, 'purchase', $3::uuid, '', t.inv_no, t.inv_date,
             'VND', t.amt, '0'::numeric, t.amt, 'TM', $4::uuid
           FROM UNNEST($5::uuid[], $6::text[], $7::date[], $8::numeric[]) AS t(doc_id, inv_no, inv_date, amt)`,
          [orgId, paginationEntity, page2DocSellerId, owner, bulkDocIds, bulkDocInvNos, bulkDocDates, bulkDocAmounts],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           )
           SELECT
             $1::uuid, t.entry_id, t.inv_date, 'Mua hang bang ke 01/TNDN', 'finance.purchase_document', t.doc_id, $2::uuid
           FROM UNNEST($3::uuid[], $4::uuid[], $5::date[]) AS t(doc_id, entry_id, inv_date)`,
          [orgId, paginationEntity, bulkDocIds, bulkDocEntryIds, bulkDocDates],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           SELECT $1::uuid, t.entry_id, 1, '152', t.amt, '0'::numeric, NULL::uuid, $2::uuid
           FROM UNNEST($3::uuid[], $4::numeric[]) AS t(entry_id, amt)
           UNION ALL
           SELECT $1::uuid, t.entry_id, 2, '331', '0'::numeric, t.amt, $5::uuid, $2::uuid
           FROM UNNEST($3::uuid[], $4::numeric[]) AS t(entry_id, amt)`,
          [orgId, paginationEntity, bulkDocEntryIds, bulkDocAmounts, page2DocSellerId],
        );

        await c.query('COMMIT');
        await c.query(
          'ANALYZE ludy_finance.cash_voucher, ludy_finance.purchase_document, ludy_finance.journal_entry, ludy_finance.journal_line',
        );
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const reportBulk = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: paginationEntity },
      { actor: asUser(owner), orgId },
    );
    const p7Bulk = reportBulk.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    // All 6 split items across Page 1 + Page 2 are evaluated:
    // 2 Page-1 vouchers (5.5M) + 2 Page-2 vouchers (5.5M) + 2 Page-2 purchase docs (5.5M) = 6 items, 16.5M.
    expect(p7Bulk?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 6,
      amount: '16500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
    });
    expect(reportBulk.decree441Scan).toEqual({
      vouchersScanned: 1007,
      purchaseDocumentsScanned: 1005,
      vouchersTruncated: false,
      purchaseDocumentsTruncated: false,
      truncated: false,
    });

    // When a hard cap is hit under caller RLS, readCitDecree441Candidates stops at the cap and explicitly flags truncated=true.
    const cappedScan = await db.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_user_context(${orgId}::uuid, ${contextToken(owner, orgId)}::text)`.execute(trx);
      return readCitDecree441Candidates(
        { trx, orgId },
        paginationEntity,
        { month: '2026-12', from: '2026-12-01', next: '2027-01-01', last: '2026-12-31' },
        { pageSize: 2, hardCap: 3 },
      );
    });
    expect(cappedScan.vouchersScanned).toBe(3);
    expect(cappedScan.purchaseDocumentsScanned).toBe(3);
    expect(cappedScan.vouchersTruncated).toBe(true);
    expect(cappedScan.purchaseDocumentsTruncated).toBe(true);
    expect(cappedScan.truncated).toBe(true);
  }, 60_000);
});
