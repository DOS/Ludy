// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for issue #8644 (RISK-1): Deep Tax Risk Audit Pair 7 —
// - migration columns on ludy_finance.cit_year_input + finance.cit.year_input.set persistence & preservation;
// - household legal_entity returns status 'not_applicable' for Pair 7;
// - company legal_entity detects all 5 Pair 7 checks end-to-end (Decree 132 30% EBITDA + 5-year FIFO expiring,
//   Circular 96 TK 811 penalties, unpaid charter capital, staff welfare cap, and 80% provisional CIT);
// - strict legal_entity & tenant RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceCitEstimate } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type TaxRiskAuditReport } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('tax risk audit Pair 7 CIT deductibility, 80% provisional CIT, and RLS isolation (#8644)', () => {
  const dbName = `ludy_test_tax_risk_pair7_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let otherOwner = '';
  let companyRisk = '';
  let companyClean = '';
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
      email: `${name}-${randomUUID().slice(0, 8)}@tax-risk-pair7.test`,
      name: null,
    });

  async function postEntry(
    entity: string,
    date: string,
    description: string,
    lines: readonly [string, string, string][],
    targetOrg = orgId,
  ): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $5, 'finance.journal_voucher', $3, $4) RETURNING id`,
            [targetOrg, date, randomUUID(), entity, description],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [targetOrg, id, no++, account, debit, credit],
          );
        }
        await a.query('COMMIT');
        return id;
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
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

    owner = await person('owner');
    otherOwner = await person('other-owner');
    const created = await createOrg(rt, asUser(owner), 'Pair 7 Risk Co', randomUUID());
    orgId = created.orgId;
    const other = await createOrg(rt, asUser(otherOwner), 'Other Tenant Co', randomUUID());
    otherOrgId = other.orgId;

    await admin(async (c) => {
      companyRisk = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      companyClean = randomUUID();
      householdEntity = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh Sach', 'company', $4),
                ($1, $3, 'Ho Kinh Doanh A', 'household', $4)`,
        [orgId, companyClean, householdEntity, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code, created_by)
         VALUES ($1, '6351', 'Chi phi lai vay', '635', '635', $2)`,
        [orgId, owner],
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

  it('persists Pair 7 cit_year_input fields and preserves them when legacy callers omit them', async () => {
    await rt.execute(
      'finance.cit.year_input.set',
      {
        year: 2026,
        legalEntityId: companyRisk,
        foundedOn: null,
        filedRevenue: null,
        expectedRevenue: null,
        relatedCompany: false,
        hasRelatedPartyTransactions: true,
        priorDisallowedInterestCarryforward: [{ originYear: 2021, remainingAmount: '40000000' }],
        registeredCharterCapital: '1000000000',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Legacy caller omits the 3 new optional fields -> existing values MUST be preserved.
    await rt.execute(
      'finance.cit.year_input.set',
      {
        year: 2026,
        legalEntityId: companyRisk,
        foundedOn: null,
        filedRevenue: null,
        expectedRevenue: null,
        relatedCompany: false,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const est = await rt.query<FinanceCitEstimate>(
      'finance.cit.estimate',
      { quarter: '2026-Q4', legalEntityId: companyRisk },
      { actor: asUser(owner), orgId },
    );
    expect(est.inputs.thisYear.hasRelatedPartyTransactions).toBe(true);
    expect(est.inputs.thisYear.priorDisallowedInterestCarryforward).toEqual([
      { originYear: 2021, remainingAmount: '40000000' },
    ]);
    expect(est.inputs.thisYear.registeredCharterCapital).toBe('1000000000');

    // Reject carry-forward with originYear >= year.
    await expect(
      rt.execute(
        'finance.cit.year_input.set',
        {
          year: 2026,
          legalEntityId: companyRisk,
          foundedOn: null,
          filedRevenue: null,
          expectedRevenue: null,
          relatedCompany: false,
          priorDisallowedInterestCarryforward: [{ originYear: 2026, remainingAmount: '1000000' }],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();
  });

  it('returns status not_applicable for household legal entities', async () => {
    const report = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: householdEntity },
      { actor: asUser(owner), orgId },
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7).toEqual({
      key: 'cit_deductibility_provisional',
      status: 'not_applicable',
      highestSeverity: null,
      findings: [],
    });
  });

  it('evaluates all 5 Pair 7 checks end-to-end and isolates other entities and tenants', async () => {
    // Seed 2026 YTD entries on companyRisk:
    // 1. Paid-in capital 4111 = 600M vs registeredCharterCapital = 1,000M => shortfall 400M (high)
    await postEntry(companyRisk, '2026-01-05', 'Gop von dieu le dot 1', [
      ['112', '600000000', '0'],
      ['4111', '0', '600000000'],
    ]);
    // 2. Revenue 511 = 1,000M, interest income 515 = 50M, interest expense 6351 = 250M, depreciation 214 = 100M (Dr 642 / Cr 214)
    // Operating profit = 1,000 - 100 + 50 - 250 - 500 (salary) = 200M
    // Net interest = 250 - 50 = 200M
    // EBITDA = 200 + 200 + 100 = 500M => 30% cap = 150M => disallowed = 50M (high)
    // Also prior carryforward from 2021 (40M) cannot be deducted (room = 0) and expires end of 2026 => 40M (medium)
    await postEntry(companyRisk, '2026-06-15', 'Doanh thu ban hang', [
      ['112', '1000000000', '0'],
      ['511', '0', '1000000000'],
    ]);
    await postEntry(companyRisk, '2026-06-20', 'Lai tien gui ngan hang', [
      ['112', '50000000', '0'],
      ['515', '0', '50000000'],
    ]);
    await postEntry(companyRisk, '2026-06-25', 'Chi phi lai vay ngan hang', [
      ['6351', '250000000', '0'],
      ['112', '0', '250000000'],
    ]);
    await postEntry(companyRisk, '2026-06-30', 'Khau hao TSCD', [
      ['642', '100000000', '0'],
      ['214', '0', '100000000'],
    ]);
    // 3. Salary 334 credit = 600M across 12 months => avgMonthlySalary = 50M; Welfare 3532 debit = 70M => excess = 20M (medium)
    await postEntry(companyRisk, '2026-10-31', 'Hach toan luong nam', [
      ['642', '600000000', '0'],
      ['334', '0', '600000000'],
    ]);
    await postEntry(companyRisk, '2026-11-10', 'Chi phuc loi nhan vien', [
      ['3532', '70000000', '0'],
      ['112', '0', '70000000'],
    ]);
    // 4. TK 811 penalty entry = 12M (high because of keyword 'phạt')
    await postEntry(companyRisk, '2026-11-15', 'Nộp phạt vi phạm hành chính thuế', [
      ['811', '12000000', '0'],
      ['112', '0', '12000000'],
    ]);
    // 5. 80% Provisional CIT: PBT = 1000 + 50 - 250 - 100 - 600 - 12 = 88M -> 20% = 17.6M -> 80% = 14.08M.
    // Pay only 4.08M on 3334 -> shortfall = 10M!
    await postEntry(companyRisk, '2026-12-10', 'Tam nop thue TNDN', [
      ['3334', '4080000', '0'],
      ['112', '0', '4080000'],
    ]);

    const report = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: companyRisk },
      { actor: asUser(owner), orgId },
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.status).toBe('finding');
    expect(p7?.highestSeverity).toBe('high');

    const byCode = new Map(p7?.findings.map((f) => [f.code, f]) ?? []);
    // Note: operatingProfit = 1000 + 50 - 250 - 100 - 600 = 100M; netInterest = 200M; dep = 100M
    // EBITDA = 100 + 200 + 100 = 400M => 30% cap = 120M => disallowed = 200 - 120 = 80M.
    expect(byCode.get('cit_decree132_interest_cap')).toMatchObject({
      severity: 'high',
      amount: '80000000',
    });
    expect(byCode.get('cit_decree132_carryforward_expiring')).toMatchObject({
      severity: 'medium',
      amount: '40000000',
    });
    expect(byCode.get('cit_tt96_tk811_penalties')).toMatchObject({
      severity: 'high',
      count: 1,
      amount: '12000000',
    });
    expect(byCode.get('cit_tt96_unpaid_charter_capital')).toMatchObject({
      severity: 'high',
      amount: '400000000',
    });
    expect(byCode.get('cit_tt96_welfare_cap')).toMatchObject({
      severity: 'medium',
      amount: '20000000',
    });
    expect(byCode.get('cit_provisional_under_80pct')).toMatchObject({
      amount: '10000000',
    });

    // Sibling company entity in same org has zero activity and zero Pair 7 findings (entity isolation).
    const cleanReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: companyClean },
      { actor: asUser(owner), orgId },
    );
    expect(cleanReport.hasData).toBe(false);
    expect(cleanReport.riskBand).toBe('no_data');
    expect(cleanReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')).toEqual({
      key: 'cit_deductibility_provisional',
      status: 'not_applicable',
      highestSeverity: null,
      findings: [],
    });

    // Another tenant with zero activity sees no_data and zero Pair 7 findings (RLS isolation).
    const otherReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12' },
      { actor: asUser(otherOwner), orgId: otherOrgId },
    );
    expect(otherReport.hasData).toBe(false);
    expect(otherReport.riskBand).toBe('no_data');
    expect(otherReport.pairs.find((p) => p.key === 'cit_deductibility_provisional')).toEqual({
      key: 'cit_deductibility_provisional',
      status: 'not_applicable',
      highestSeverity: null,
      findings: [],
    });
  });

  it('attributes on-time January 3334 payments to the prior tax year without double-counting across years (#8688)', async () => {
    const companyJan3334 = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Cong ty Tam nop Thang 1', 'company', $3)`,
        [orgId, companyJan3334, owner],
      );
    });

    // 2026 profit = 500M -> 20% CIT = 100M -> 80% provisional threshold = 80M.
    await postEntry(companyJan3334, '2026-06-15', 'Doanh thu ban hang 2026', [
      ['112', '500000000', '0'],
      ['511', '0', '500000000'],
    ]);
    await postEntry(companyJan3334, '2026-12-10', 'Tam nop thue TNDN', [
      ['3334', '50000000', '0'],
      ['112', '0', '50000000'],
    ]);
    // Unattributed Jan payment (must NOT clear 2026; counts for 2027) and late Feb payment for 2026 (must NOT clear 2026 or count for 2027).
    await postEntry(companyJan3334, '2027-01-15', 'Tam nop thue TNDN', [
      ['3334', '10000000', '0'],
      ['112', '0', '10000000'],
    ]);
    await postEntry(companyJan3334, '2027-02-05', 'Tam nop thue TNDN nam 2026', [
      ['3334', '20000000', '0'],
      ['112', '0', '20000000'],
    ]);

    const beforeOnTimeJan = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: companyJan3334 },
      { actor: asUser(owner), orgId },
    );
    const beforeFinding = beforeOnTimeJan.pairs
      .find((p) => p.key === 'cit_deductibility_provisional')
      ?.findings.find((f) => f.code === 'cit_provisional_under_80pct');
    expect(beforeFinding).toMatchObject({ amount: '30000000' });

    // On-time Jan 20 payment explicitly attributed to 2026 clears the 2026 shortfall.
    await postEntry(companyJan3334, '2027-01-20', 'Tam nop thue TNDN Q4/2026', [
      ['3334', '30000000', '0'],
      ['112', '0', '30000000'],
    ]);

    const afterOnTimeJan = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: companyJan3334 },
      { actor: asUser(owner), orgId },
    );
    expect(
      afterOnTimeJan.pairs
        .find((p) => p.key === 'cit_deductibility_provisional')
        ?.findings.find((f) => f.code === 'cit_provisional_under_80pct'),
    ).toBeUndefined();

    // 2027 profit = 500M -> 20% CIT = 100M (booksStart is 2026-06-15, not full prior year) -> 80% threshold = 80M.
    // Only the unattributed 2027-01-15 payment (10M) counts for 2027; the 2026-attributed Jan/Feb payments are excluded -> shortfall = 70M.
    await postEntry(companyJan3334, '2027-06-15', 'Doanh thu ban hang 2027', [
      ['112', '500000000', '0'],
      ['511', '0', '500000000'],
    ]);

    const report2027 = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2027-12', legalEntityId: companyJan3334 },
      { actor: asUser(owner), orgId },
    );
    const finding2027 = report2027.pairs
      .find((p) => p.key === 'cit_deductibility_provisional')
      ?.findings.find((f) => f.code === 'cit_provisional_under_80pct');
    expect(finding2027).toMatchObject({ amount: '70000000' });
  });

  it('marks the 80% provisional CIT check unavailable for non-calendar fiscal years (#8688)', async () => {
    const nonCal = await createOrg(rt, asUser(owner), 'June FY Co', randomUUID());
    const nonCalEntity = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by)
         VALUES ($1, 6, $2)`,
        [nonCal.orgId, owner],
      );
      return (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [nonCal.orgId],
        )
      ).rows[0]?.id as string;
    });

    // Seed 2026 profit with zero 3334 payment plus a TK 811 penalty entry.
    await postEntry(
      nonCalEntity,
      '2026-06-15',
      'Doanh thu ban hang',
      [
        ['112', '500000000', '0'],
        ['511', '0', '500000000'],
      ],
      nonCal.orgId,
    );
    await postEntry(
      nonCalEntity,
      '2026-11-10',
      'Nộp phạt vi phạm hành chính thuế',
      [
        ['811', '5000000', '0'],
        ['112', '0', '5000000'],
      ],
      nonCal.orgId,
    );

    const report = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-12', legalEntityId: nonCalEntity },
      { actor: asUser(owner), orgId: nonCal.orgId },
    );
    const p7 = report.pairs.find((p) => p.key === 'cit_deductibility_provisional');
    expect(p7?.findings.find((f) => f.code === 'cit_provisional_under_80pct')).toBeUndefined();
    expect(p7?.findings.find((f) => f.code === 'cit_tt96_tk811_penalties')).toMatchObject({
      severity: 'high',
      count: 1,
      amount: '5000000',
    });
  });
});
