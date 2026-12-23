// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for issue #11958: Decree 441/2026/ND-CP CIT non-cash payment exceptions separated from VAT checks
// in finance.tax_risk_audit.period under caller RLS and legal_entity isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type TaxRiskAuditReport } from '@ludy/mod-finance';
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
  let otherOwner = '';
  let companyEntity = '';
  let householdEntity = '';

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
    otherOwner = await person('other-owner');
    const created = await createOrg(rt, asUser(owner), 'Decree 441 Test Co', randomUUID());
    orgId = created.orgId;
    const other = await createOrg(rt, asUser(otherOwner), 'Isolated Tenant Co', randomUUID());
    otherOrgId = other.orgId;

    await admin(async (c) => {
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
    const payrollVoucherId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        // Individual agricultural producer (kind = 'person')
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
           VALUES ($1, $2, 'person', 'Nguyen Van Nong Dan')`,
          [orgId, farmerPartyId],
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
          [orgId, randomUUID(), companyEntity, farmerPartyId, owner, randomUUID()],
        );

        // Cash salary payment voucher touching TK 334 in 2026-12
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, person_name, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', 3, '2026-12-25', '1111', 'Le Thi Nhan Vien', 'Chi luong thang 12 bang tien mat', '7500000', $4)`,
          [orgId, payrollVoucherId, companyEntity, owner],
        );
        const payrollJeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-25', 'Chi luong thang 12', 'finance.cash_voucher', $3, $4)`,
          [orgId, payrollJeId, payrollVoucherId, companyEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '334', '7500000', '0'),
                  ($1, $2, 2, '1111', '0', '7500000')`,
          [orgId, payrollJeId],
        );

        // Corporate VAT purchase invoice >= 5M paid in cash -> triggers Pair 6 VAT non-cash check
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date,
             currency, subtotal, vat_amount, total, payment_method, created_by
           ) VALUES (
             $1, $2, $3, 'purchase', $4, '1C26TAA', '0000101', '2026-12-18',
             'VND', '6000000', '600000', '6600000', 'TM', $5
           )`,
          [orgId, randomUUID(), companyEntity, corpVendorId, owner],
        );

        // Pre-2026 cash vouchers must NOT trigger Decree 441
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, created_by
           ) VALUES
             ($1, $2, $3, 'cash_payment', 10, '2025-12-15', '1111', $4, 'Thu mua nong san 2025', '6000000', $5)`,
          [orgId, randomUUID(), companyEntity, farmerPartyId, owner],
        );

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
    const p6 = report2026.pairs.find((p) => p.key === 'cash_threshold_unusual');
    const vatFinding = p6?.findings.find((f) => f.code === 'non_cash_invoice_unchecked');
    expect(vatFinding).toMatchObject({
      pair: 'cash_threshold_unusual',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
    });

    // Pair 7 surfaces distinct CIT Decree 441 findings for accountant verification
    const p7 = report2026.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toMatchObject({
      pair: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      count: 2,
      amount: '5500000',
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

    // Pre-2026 period does not trigger Decree 441 CIT findings
    const report2025 = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2025-12', legalEntityId: companyEntity },
      { actor: asUser(owner), orgId },
    );
    const p72025 = report2025.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p72025?.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toBeUndefined();
    expect(p72025?.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toBeUndefined();

    // Household entity marks Pair 7 not_applicable
    const householdReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: householdEntity },
      { actor: asUser(owner), orgId },
    );
    expect(householdReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')?.status).toBe('not_applicable');

    // Tenant RLS isolation: other org sees zero Decree 441 findings
    const otherReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12' },
      { actor: asUser(otherOwner), orgId: otherOrgId },
    );
    expect(otherReport.findings.find((f) => f.code === 'cit_decree441_cash_purchase_review')).toBeUndefined();
    expect(otherReport.findings.find((f) => f.code === 'cit_decree441_cash_payroll_review')).toBeUndefined();
  });
});
