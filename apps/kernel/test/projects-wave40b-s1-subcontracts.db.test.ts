// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40B Slice 1 (#12415): Comprehensive PG17 DB integration tests for:
//   1. Subcontractor Work Package CRUD, sequential auto-code (SUB-001, SUB-002), custom code uniqueness,
//      BOQ line linking, currency parity, date/retention/amount validation, optimistic concurrency,
//      contract-amount floor guard against cumulativeCertified, and delete protection when approved certs exist.
//   2. Progress Acceptance Certificates: auto-incrementing certNo, site-log evidence linking, decimal.js
//      retention and net-payable math (VND & USD half-up rounding), explicit retention override validation,
//      update/delete lifecycle guards, rejection path (no expense, excluded from cumulative totals).
//   3. Human-approved expense handoff: atomic project_expense (category: 'contractor', amount: netPayable,
//      linked budgetLineId), marginSummary & projects.budget_line.variance_summary reconciliation with zero
//      double-counting, recordExpense=false path, vendorName 120-char safe truncation, and PII-free audit rows.
//   4. Query filtering (status, budgetLineId, limit), PDPL erasure across all 6 free-text PII columns,
//      and offboarding export snapshot coverage.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBudgetLineVarianceSummaryResult,
  zProjectSubcontractCertDecideResult,
  zProjectSubcontractCertDeleteResult,
  zProjectSubcontractCertMutateResult,
  zProjectSubcontractDeleteResult,
  zProjectSubcontractDetail,
  zProjectSubcontractListResult,
  zProjectSubcontractMutateResult,
  zProjectSubcontractSummaryResult,
  type ProjectBudgetLineMutateResult,
  type ProjectBudgetLineVarianceSummaryResult,
  type ProjectSiteLogMutateResult,
  type ProjectSubcontractCertDecideResult,
  type ProjectSubcontractCertDeleteResult,
  type ProjectSubcontractCertMutateResult,
  type ProjectSubcontractDeleteResult,
  type ProjectSubcontractDetail,
  type ProjectSubcontractListResult,
  type ProjectSubcontractMutateResult,
  type ProjectSubcontractSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 40B Slice 1 (#12415): subcontractor work packages, acceptance certificates, BOQ reconciliation & expense handoff', () => {
  const dbName = `ludy_test_w40b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  type Person = { id: string; email: string };
  let owner: Person;
  let orgId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w40b.example.com',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  const exec = <T>(who: Person, command: string, input: unknown, targetOrgId = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey: randomUUID() });

  const query = <T>(who: Person, name: string, input: unknown, targetOrgId = orgId) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId: targetOrgId });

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

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';

    appPool = createPool({ connectionString: appU.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerU.toString(), max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    owner = await createPerson('owner-40b');
    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Xay dung Wave40B')).orgId;
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('handles subcontract CRUD, auto-code, validation, optimistic concurrency, cert workflow, BOQ variance reconciliation, and VND/USD decimal math', async () => {
    const project = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Biet thu Thao Dien',
      visibility: 'org',
      budgetCurrency: 'VND',
      budgetAmount: '500000000.00',
    });
    const projectId = project.projectId;
    const otherProject = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Du an Khac',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    // Create BOQ budget line & site log
    const boqLine = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-MEP',
        name: 'Thi cong dien nuoc MEP',
        category: 'subcontractor',
        plannedAmount: '150000000.00',
      })
    ).line;
    const otherBoqLine = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId: otherProject.projectId,
        code: 'BOQ-OTHER',
        name: 'Hang muc du an khac',
        category: 'subcontractor',
        plannedAmount: '50000000.00',
      })
    ).line;

    const siteLog = (
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-18',
        title: 'Hoan thanh di ong dien am tuong tang 1',
      })
    ).siteLog;
    const otherSiteLog = (
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId: otherProject.projectId,
        logDate: '2026-12-18',
        title: 'Nhat ky du an khac',
      })
    ).siteLog;

    // Validation checks: currency mismatch, invalid dates, retention > 50%, cross-project BOQ line, zero contract amount
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Vendor USD',
        title: 'Wrong Currency',
        contractAmount: '1000.00',
        currency: 'USD',
      }),
      'PROJECT_SUBCONTRACT_CURRENCY_MISMATCH',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Vendor Dates',
        title: 'Bad Dates',
        contractAmount: '10000000.00',
        startDate: '2026-12-20',
        dueDate: '2026-12-10',
      }),
      'PROJECT_SUBCONTRACT_INVALID_DATES',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Vendor Retention',
        title: 'High Retention',
        contractAmount: '10000000.00',
        retentionPercent: '55.00',
      }),
      'PROJECT_SUBCONTRACT_INVALID_RETENTION',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        budgetLineId: otherBoqLine.id,
        vendorName: 'Vendor BOQ',
        title: 'Cross Project BOQ',
        contractAmount: '10000000.00',
      }),
      'PROJECT_BUDGET_LINE_NOT_FOUND',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Vendor Zero',
        title: 'Zero Contract',
        contractAmount: '0.00',
      }),
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
    );

    // Create package #1 (auto-code SUB-001) with long vendorName (>120 chars) to test safe expense truncation
    const longVendor = `Cong ty TNHH Co dien & Xay lap Minh Phat ${'X'.repeat(110)}`;
    const sub1Res = zProjectSubcontractMutateResult.parse(
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId,
        budgetLineId: boqLine.id,
        vendorName: longVendor,
        vendorContact: '0901234567 - minhphat@example.com',
        title: 'Goi MEP toan nha',
        scopeSummary: 'Thi cong dien, nuoc va PCCC tang 1-3',
        contractAmount: '100000000.00',
        retentionPercent: '5.00',
        startDate: '2026-12-01',
        dueDate: '2027-02-01',
        status: 'active',
      }),
    );
    expect(sub1Res.subcontract.code).toBe('SUB-001');
    expect(sub1Res.subcontract.currency).toBe('VND');
    expect(sub1Res.subcontract.budgetLineCode).toBe('BOQ-MEP');
    expect(sub1Res.subcontract.remainingBalance).toBe('100000000.00');
    expect(sub1Res.subcontract.certifiedPercent).toBe('0.00');

    // Create package #2 (auto-code SUB-002), and verify duplicate code rejection
    const sub2Res = zProjectSubcontractMutateResult.parse(
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Doi Son Nuoc Hoa Binh',
        title: 'Goi son ba mat tien',
        contractAmount: '40000000.00',
        status: 'draft',
      }),
    );
    expect(sub2Res.subcontract.code).toBe('SUB-002');
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create', {
        projectId,
        code: 'SUB-001',
        vendorName: 'Duplicate',
        title: 'Duplicate Code',
        contractAmount: '10000000.00',
      }),
      'PROJECT_SUBCONTRACT_CODE_EXISTS',
    );

    // Update package #2 and check optimistic concurrency
    const sub2Updated = zProjectSubcontractMutateResult.parse(
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.update', {
        projectId,
        subcontractId: sub2Res.subcontract.id,
        expectedUpdatedAt: sub2Res.subcontract.updatedAt,
        title: 'Goi son ba mat tien + chong tham',
        contractAmount: '45000000.00',
      }),
    );
    expect(sub2Updated.subcontract.contractAmount).toBe('45000000.00');
    // Draft subcontract cannot receive certificates
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub2Res.subcontract.id,
        claimedAmount: '5000000.00',
      }),
      'PROJECT_SUBCONTRACT_NOT_ACTIVE',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update', {
        projectId,
        subcontractId: sub2Res.subcontract.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        title: 'Stale write',
      }),
      'PROJECT_SUBCONTRACT_STALE',
    );

    // Delete package #2 (no approved certs) succeeds
    const sub2Del = zProjectSubcontractDeleteResult.parse(
      await exec<ProjectSubcontractDeleteResult>(owner, 'projects.subcontract.delete', {
        projectId,
        subcontractId: sub2Res.subcontract.id,
      }),
    );
    expect(sub2Del.deleted).toBe(true);
    expect(sub2Del.summary.subcontractCount).toBe(1);

    // Cert #1 on package #1: cross-project siteLogId rejected, valid siteLogId linked, auto-calculated retention
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        siteLogId: otherSiteLog.id,
        claimedAmount: '50000000.00',
      }),
      'PROJECT_SITE_LOG_NOT_FOUND',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        claimedAmount: '50000000.00',
        certifiedAmount: '40000000.00',
        retentionHeld: '45000000.00',
      }),
      'PROJECT_SUBCONTRACT_INVALID_RETENTION',
    );

    const cert1Res = zProjectSubcontractCertMutateResult.parse(
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        periodFrom: '2026-12-01',
        periodTo: '2026-12-18',
        siteLogId: siteLog.id,
        claimedAmount: '52000000.00',
        certifiedAmount: '50000000.00',
        workSummary: 'Nghiem thu dot 1 he thong dien am tuong',
        status: 'draft',
      }),
    );
    expect(cert1Res.cert.certNo).toBe(1);
    expect(cert1Res.cert.certifiedAmount).toBe('50000000.00');
    expect(cert1Res.cert.retentionHeld).toBe('2500000.00');
    expect(cert1Res.cert.netPayable).toBe('47500000.00');
    expect(cert1Res.cert.siteLogId).toBe(siteLog.id);
    expect(cert1Res.cert.siteLogTitle).toBe('Hoan thanh di ong dien am tuong tang 1');

    // Update cert #1 -> submitted; stale expectedUpdatedAt rejected
    const cert1Submitted = zProjectSubcontractCertMutateResult.parse(
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.update_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert1Res.cert.id,
        expectedUpdatedAt: cert1Res.cert.updatedAt,
        status: 'submitted',
        inspectionNotes: 'Da kiem tra ap luc ong nuoc dat chuan',
      }),
    );
    expect(cert1Submitted.cert.status).toBe('submitted');
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert1Res.cert.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        workSummary: 'Stale',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );

    // Approve cert #1 -> atomic project_expense handoff + marginSummary + BOQ variance reconciliation
    const cert1Approved = zProjectSubcontractCertDecideResult.parse(
      await exec<ProjectSubcontractCertDecideResult>(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert1Res.cert.id,
        expectedUpdatedAt: cert1Submitted.cert.updatedAt,
        decision: 'approve',
        recordExpense: true,
        incurredOn: '2026-12-19',
      }),
    );
    expect(cert1Approved.cert.status).toBe('approved');
    expect(cert1Approved.cert.approvedBy).toBe(owner.id);
    expect(cert1Approved.cert.approvedAt).toBeTruthy();
    expect(cert1Approved.expenseId).toBeTruthy();
    expect(cert1Approved.subcontract.cumulativeCertified).toBe('50000000.00');
    expect(cert1Approved.subcontract.cumulativeRetentionHeld).toBe('2500000.00');
    expect(cert1Approved.subcontract.cumulativeNetPayable).toBe('47500000.00');
    expect(cert1Approved.subcontract.remainingBalance).toBe('50000000.00');
    expect(cert1Approved.subcontract.certifiedPercent).toBe('50.00');
    expect(cert1Approved.marginSummary?.expenseTotalAmount).toBe('47500000.0000');

    // Verify created project_expense row has category='contractor', truncated vendorName <= 120, and linked budget_line_id
    const expRow = await admin(async (c) => {
      const r = await c.query<{
        category: string;
        amount: string;
        currency: string;
        vendor_name: string | null;
        budget_line_id: string | null;
      }>(
        `SELECT category, amount::text, currency, vendor_name, budget_line_id
           FROM ludy_projects.project_expense
          WHERE org_id = $1 AND id = $2`,
        [orgId, cert1Approved.expenseId],
      );
      return r.rows[0]!;
    });
    expect(expRow.category).toBe('contractor');
    expect(expRow.amount).toBe('47500000.0000');
    expect(expRow.currency).toBe('VND');
    expect((expRow.vendor_name ?? '').length).toBeLessThanOrEqual(120);
    expect(expRow.budget_line_id).toBe(boqLine.id);

    // Verify BOQ variance summary includes the 47.5M expense exactly once (zero double-counting)
    const variance = zProjectBudgetLineVarianceSummaryResult.parse(
      await query<ProjectBudgetLineVarianceSummaryResult>(owner, 'projects.budget_line.variance_summary', {
        projectId,
      }),
    );
    const mepLine = variance.lines.find((l) => l.id === boqLine.id)!;
    expect(mepLine.actualExpenseAmount).toBe('47500000.0000');
    expect(mepLine.actualAmount).toBe('47500000.0000');

    // Guard checks after approval: cannot edit/delete approved cert, cannot delete package, cannot lower contractAmount below 50M
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert1Res.cert.id,
        expectedUpdatedAt: cert1Approved.cert.updatedAt,
        workSummary: 'Post-approval tamper',
      }),
      'PROJECT_SUBCONTRACT_CERT_NOT_EDITABLE',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.delete_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert1Res.cert.id,
      }),
      'PROJECT_SUBCONTRACT_CERT_ALREADY_APPROVED',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.delete', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
      }),
      'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        expectedUpdatedAt: cert1Approved.subcontract.updatedAt,
        contractAmount: '40000000.00',
      }),
      'PROJECT_SUBCONTRACT_AMOUNT_BELOW_CERTIFIED',
    );

    // Cert #2: reject path creates NO expense and does not affect cumulativeCertified; then delete rejected cert succeeds
    const cert2Res = zProjectSubcontractCertMutateResult.parse(
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        claimedAmount: '15000000.00',
        status: 'submitted',
      }),
    );
    expect(cert2Res.cert.certNo).toBe(2);
    const cert2Rejected = zProjectSubcontractCertDecideResult.parse(
      await exec<ProjectSubcontractCertDecideResult>(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert2Res.cert.id,
        expectedUpdatedAt: cert2Res.cert.updatedAt,
        decision: 'reject',
        inspectionNotes: 'Chua dat do doc ong thoat nuoc',
      }),
    );
    expect(cert2Rejected.cert.status).toBe('rejected');
    expect(cert2Rejected.expenseId).toBeNull();
    expect(cert2Rejected.subcontract.cumulativeCertified).toBe('50000000.00');
    const cert2Del = zProjectSubcontractCertDeleteResult.parse(
      await exec<ProjectSubcontractCertDeleteResult>(owner, 'projects.subcontract.delete_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert2Res.cert.id,
      }),
    );
    expect(cert2Del.deleted).toBe(true);

    // Cert #3: approve with recordExpense=false (no expense created, still updates cumulative totals)
    const cert3Res = zProjectSubcontractCertMutateResult.parse(
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        claimedAmount: '20000000.00',
        status: 'submitted',
      }),
    );
    expect(cert3Res.cert.certNo).toBe(3);
    const cert3Approved = zProjectSubcontractCertDecideResult.parse(
      await exec<ProjectSubcontractCertDecideResult>(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
        certId: cert3Res.cert.id,
        expectedUpdatedAt: cert3Res.cert.updatedAt,
        decision: 'approve',
        recordExpense: false,
      }),
    );
    expect(cert3Approved.expenseId).toBeNull();
    expect(cert3Approved.subcontract.cumulativeCertified).toBe('70000000.00');
    expect(cert3Approved.subcontract.remainingBalance).toBe('30000000.00');

    // Query list / get / summary
    const listFiltered = zProjectSubcontractListResult.parse(
      await query<ProjectSubcontractListResult>(owner, 'projects.subcontract.list', {
        projectId,
        status: 'active',
        budgetLineId: boqLine.id,
      }),
    );
    expect(listFiltered.items).toHaveLength(1);
    expect(listFiltered.summary.totalContracted).toBe('100000000.00');
    expect(listFiltered.summary.totalCertified).toBe('70000000.00');

    const detail = zProjectSubcontractDetail.parse(
      await query<ProjectSubcontractDetail>(owner, 'projects.subcontract.get', {
        projectId,
        subcontractId: sub1Res.subcontract.id,
      }),
    );
    expect(detail.budgetLine?.code).toBe('BOQ-MEP');
    expect(detail.certs).toHaveLength(2);

    const summaryOnly = zProjectSubcontractSummaryResult.parse(
      await query<ProjectSubcontractSummaryResult>(owner, 'projects.subcontract.summary', { projectId }),
    );
    expect(summaryOnly.summary.totalNetPayable).toBe('66500000.00');
    expect(summaryOnly.canManage).toBe(true);

    // USD half-up rounding test: 1234.56 * 7.50% = 92.592 -> 92.59 retention, 1141.97 net payable
    const usdProject = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Global Consulting USD',
      visibility: 'org',
      budgetCurrency: 'USD',
    });
    const usdSub = await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
      projectId: usdProject.projectId,
      vendorName: 'Global Freelance Studio',
      title: 'Frontend Engineering Sprint',
      contractAmount: '5000.00',
      currency: 'USD',
      retentionPercent: '7.50',
      status: 'active',
    });
    const usdCert = await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
      projectId: usdProject.projectId,
      subcontractId: usdSub.subcontract.id,
      claimedAmount: '1234.56',
      status: 'submitted',
    });
    expect(usdCert.cert.retentionHeld).toBe('92.59');
    expect(usdCert.cert.netPayable).toBe('1141.97');
    expect(usdCert.cert.currency).toBe('USD');

    // VND integer rounding (33333 * 5% = 1666.65 -> 1667.00 retention, 31666.00 net), claimedAmount correction re-derives certifiedAmount,
    // subcontract edit invalidates stale pending cert approval, terminated package totalRemaining stays consistent, and cursor pagination works
    const vndEdgeProj = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'VND Rounding & Pagination 40B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const vndSubA = await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
      projectId: vndEdgeProj.projectId,
      vendorName: 'Nha thau VND A',
      title: 'Goi A',
      contractAmount: '1000000.00',
      retentionPercent: '5.00',
      status: 'active',
    });
    const vndSubB = await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
      projectId: vndEdgeProj.projectId,
      vendorName: 'Nha thau VND B',
      title: 'Goi B',
      contractAmount: '2000000.00',
      retentionPercent: '5.00',
      status: 'active',
    });
    const page1 = zProjectSubcontractListResult.parse(
      await query<ProjectSubcontractListResult>(owner, 'projects.subcontract.list', {
        projectId: vndEdgeProj.projectId,
        limit: 1,
      }),
    );
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = zProjectSubcontractListResult.parse(
      await query<ProjectSubcontractListResult>(owner, 'projects.subcontract.list', {
        projectId: vndEdgeProj.projectId,
        limit: 1,
        cursor: page1.nextCursor!,
      }),
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);
    expect(page2.nextCursor).toBeNull();

    // Claimed amount typo correction (50000 -> 33333) re-derives certifiedAmount & VND integer retention (1667.00)
    const roundCert = await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
      claimedAmount: '50000',
      status: 'draft',
    });
    const correctedCert = await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.update_cert', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
      certId: roundCert.cert.id,
      expectedUpdatedAt: roundCert.cert.updatedAt,
      claimedAmount: '33333',
      status: 'submitted',
    });
    expect(correctedCert.cert.claimedAmount).toBe('33333.00');
    expect(correctedCert.cert.certifiedAmount).toBe('33333.00');
    expect(correctedCert.cert.retentionHeld).toBe('1667.00');
    expect(correctedCert.cert.netPayable).toBe('31666.00');

    // certifiedAmount > claimedAmount rejected
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update_cert', {
        projectId: vndEdgeProj.projectId,
        subcontractId: vndSubA.subcontract.id,
        certId: roundCert.cert.id,
        expectedUpdatedAt: correctedCert.cert.updatedAt,
        certifiedAmount: '40000',
      }),
      'PROJECT_SUBCONTRACT_INVALID_AMOUNT',
    );

    // Updating subcontract vendor invalidates pending cert's updatedAt so concurrent stale decide_cert fails 409
    await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.update', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
      expectedUpdatedAt: correctedCert.subcontract.updatedAt,
      vendorName: 'Nha thau VND A (Updated)',
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId: vndEdgeProj.projectId,
        subcontractId: vndSubA.subcontract.id,
        certId: roundCert.cert.id,
        expectedUpdatedAt: correctedCert.cert.updatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );

    // Reloading fresh cert updatedAt allows approval, then terminating vndSubA keeps totalRemaining scoped to non-terminated packages (2,000,000.00)
    const freshDetail = await query<ProjectSubcontractDetail>(owner, 'projects.subcontract.get', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
    });
    const approvedRound = await exec<ProjectSubcontractCertDecideResult>(owner, 'projects.subcontract.decide_cert', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
      certId: roundCert.cert.id,
      expectedUpdatedAt: freshDetail.certs[0]!.updatedAt,
      expectedSubcontractUpdatedAt: freshDetail.subcontract.updatedAt,
      decision: 'approve',
      recordExpense: true,
    });
    expect(approvedRound.cert.netPayable).toBe('31666.00');
    const terminatedA = await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.update', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubA.subcontract.id,
      expectedUpdatedAt: approvedRound.subcontract.updatedAt,
      status: 'terminated',
    });
    expect(terminatedA.summary.totalContracted).toBe('2000000.00');
    expect(terminatedA.summary.totalCertified).toBe('33333.00');
    expect(terminatedA.summary.totalRemaining).toBe('2000000.00');
    expect(vndSubB.subcontract.status).toBe('active');

    // Verify FK cascade/SET NULL runtime write declarations:
    // (a) deleting a BOQ line linked to a subcontract sets budget_line_id = NULL cleanly
    const tempBoq = await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
      projectId: vndEdgeProj.projectId,
      code: 'BOQ-TMP',
      name: 'Hang muc tam',
      category: 'subcontractor',
      plannedAmount: '5000000.00',
    });
    const tempSiteLog = await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
      projectId: vndEdgeProj.projectId,
      logDate: '2026-12-21',
      title: 'Nhat ky tam cho cert nhap',
    });
    const vndSubBLinked = await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.update', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubB.subcontract.id,
      expectedUpdatedAt: vndSubB.subcontract.updatedAt,
      budgetLineId: tempBoq.line.id,
    });
    expect(vndSubBLinked.subcontract.budgetLineId).toBe(tempBoq.line.id);
    await exec(owner, 'projects.budget_line.delete', {
      projectId: vndEdgeProj.projectId,
      budgetLineId: tempBoq.line.id,
    });
    const afterBoqDel = await query<ProjectSubcontractDetail>(owner, 'projects.subcontract.get', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubB.subcontract.id,
    });
    expect(afterBoqDel.subcontract.budgetLineId).toBeNull();

    // (b) deleting a site log linked to a submitted cert sets site_log_id = NULL AND bumps cert.updated_at so stale decide_cert fails 409
    const draftCertForCascade = await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubB.subcontract.id,
      siteLogId: tempSiteLog.siteLog.id,
      claimedAmount: '100000.00',
      status: 'submitted',
    });
    expect(draftCertForCascade.cert.siteLogId).toBe(tempSiteLog.siteLog.id);
    await exec(owner, 'projects.site_log.delete', {
      projectId: vndEdgeProj.projectId,
      siteLogId: tempSiteLog.siteLog.id,
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId: vndEdgeProj.projectId,
        subcontractId: vndSubB.subcontract.id,
        certId: draftCertForCascade.cert.id,
        expectedUpdatedAt: draftCertForCascade.cert.updatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const certAfterLogDel = await query<ProjectSubcontractDetail>(owner, 'projects.subcontract.get', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubB.subcontract.id,
    });
    expect(certAfterLogDel.certs[0]!.siteLogId).toBeNull();

    // (c) deleting a subcontract with a draft cert cascades cleanly via declared writes
    const delSubB = await exec<ProjectSubcontractDeleteResult>(owner, 'projects.subcontract.delete', {
      projectId: vndEdgeProj.projectId,
      subcontractId: vndSubB.subcontract.id,
    });
    expect(delSubB.deleted).toBe(true);

    // Audit events contain zero raw PII strings
    const auditDetails = await admin(async (c) => {
      const r = await c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command LIKE 'projects.subcontract.%'`,
        [orgId],
      );
      return r.rows;
    });
    expect(auditDetails.length).toBeGreaterThan(0);
    for (const row of auditDetails) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('minhphat@example.com');
      expect(serialized).not.toContain('Goi MEP toan nha');
      expect(serialized).not.toContain('Nghiem thu dot 1 he thong dien am tuong');
    }
  });

  it('supports offboarding export snapshot and PDPL erasure across all 6 free-text PII columns without CHECK violations', async () => {
    const pdplEmail = 'subcontractor-pdpl-40b@example.com';
    const proj = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Du an PDPL 40B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    const sub = (
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId: proj.projectId,
        vendorName: pdplEmail,
        vendorContact: `Lien he ${pdplEmail}`,
        title: `Goi thau ${pdplEmail}`,
        scopeSummary: `Pham vi lam viec voi ${pdplEmail}`,
        contractAmount: '20000000.00',
        status: 'active',
      })
    ).subcontract;
    const cert = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId: proj.projectId,
        subcontractId: sub.id,
        claimedAmount: '10000000.00',
        workSummary: `Nghiem thu cung ${pdplEmail}`,
        inspectionNotes: `Ghi chu kiem tra ${pdplEmail}`,
        status: 'draft',
      })
    ).cert;

    const snapshotOf = async (table: string) => {
      const out: Array<Record<string, unknown>> = [];
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'org-export' }, orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) {
            out.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      );
      return out;
    };
    const exportedSubs = await snapshotOf('projects.project_subcontract');
    const exportedCerts = await snapshotOf('projects.project_subcontract_cert');
    expect(exportedSubs.some((r) => r.id === sub.id)).toBe(true);
    expect(exportedCerts.some((r) => r.id === cert.id)).toBe(true);

    // PDPL erasure redacts all 6 free-text columns cleanly (preserving non-empty CHECK constraints on vendor_name & title)
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await admin(async (c) => {
      const s = await c.query<{
        vendor_name: string;
        vendor_contact: string;
        title: string;
        scope_summary: string;
      }>(
        `SELECT vendor_name, vendor_contact, title, scope_summary
           FROM ludy_projects.project_subcontract
          WHERE org_id = $1 AND id = $2`,
        [orgId, sub.id],
      );
      const sc = await c.query<{ work_summary: string; inspection_notes: string }>(
        `SELECT work_summary, inspection_notes
           FROM ludy_projects.project_subcontract_cert
          WHERE org_id = $1 AND id = $2`,
        [orgId, cert.id],
      );
      return { sub: s.rows[0]!, cert: sc.rows[0]! };
    });

    for (const val of [
      afterErase.sub.vendor_name,
      afterErase.sub.vendor_contact,
      afterErase.sub.title,
      afterErase.sub.scope_summary,
      afterErase.cert.work_summary,
      afterErase.cert.inspection_notes,
    ]) {
      expect(val).not.toContain(pdplEmail);
    }
    expect(afterErase.sub.vendor_name.trim().length).toBeGreaterThan(0);
    expect(afterErase.sub.title.trim().length).toBeGreaterThan(0);
  });

  it('invalidates pending subcontract certs on linked site-log/photo/budget-line mutations, blocks non-manager member edits on linked evidence, and rejects archived budget lines on approval (#12462)', async () => {
    // Invite a regular non-manager member into the org
    const member = await createPerson('member-12462');
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: member.email, role: 'member' },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(member) },
    );

    const proj = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Du an Kiem thu Invalidation 12462',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const projectId = proj.projectId;

    // -------------------------------------------------------------------------
    // 1. Site-log & photo mutation invalidation + non-manager member 403 guard
    // -------------------------------------------------------------------------
    const subEvidence = (
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId,
        vendorName: 'Nha thau Dien Nuoc 12462',
        title: 'Goi dien nuoc tang 1',
        contractAmount: '80000000.00',
        retentionPercent: '5.00',
        status: 'active',
      })
    ).subcontract;

    // Member creates a draft site log and attaches an initial photo (allowed before cert links it)
    const draftLog = (
      await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-22',
        title: 'Nhat ky thi cong ban dau',
      })
    ).siteLog;
    const initialPhotoId = randomUUID();
    const initialPhoto = await exec<{ photo: { id: string } }>(member, 'projects.site_log.photo_attach', {
      photoId: initialPhotoId,
      projectId,
      siteLogId: draftLog.id,
      filename: 'before-12462.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 2048,
      sha256: '1'.repeat(64),
      storageKey: `projects/${orgId}/${initialPhotoId}`,
    });
    await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.update', {
      projectId,
      siteLogId: draftLog.id,
      title: 'Nhat ky thi cong truoc khi gan bien ban',
    });

    // Manager links draftLog to both a submitted cert and a draft cert
    const submittedCert = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: subEvidence.id,
        siteLogId: draftLog.id,
        claimedAmount: '20000000.00',
        status: 'submitted',
      })
    ).cert;
    const draftCert = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: subEvidence.id,
        siteLogId: draftLog.id,
        claimedAmount: '10000000.00',
        status: 'draft',
      })
    ).cert;

    // Non-manager member must receive clean 403 FORBIDDEN (never raw PG RLS 42501) on all site-log/photo mutations
    const memberExtraPhotoId = randomUUID();
    await expectErrorCode(
      exec(member, 'projects.site_log.update', {
        projectId,
        siteLogId: draftLog.id,
        title: 'Member edit blocked',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.photo_attach', {
        photoId: memberExtraPhotoId,
        projectId,
        siteLogId: draftLog.id,
        filename: 'blocked.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 1024,
        sha256: '2'.repeat(64),
        storageKey: `projects/${orgId}/${memberExtraPhotoId}`,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: draftLog.id,
        photoId: initialPhoto.photo.id,
        caption: 'Member caption blocked',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.photo_delete', {
        projectId,
        siteLogId: draftLog.id,
        photoId: initialPhoto.photo.id,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.delete', {
        projectId,
        siteLogId: draftLog.id,
      }),
      'FORBIDDEN',
    );

    const reloadCertUpdatedAt = async (subId: string, certId: string) => {
      const d = await query<ProjectSubcontractDetail>(owner, 'projects.subcontract.get', {
        projectId,
        subcontractId: subId,
      });
      return {
        subUpdatedAt: d.subcontract.updatedAt,
        budgetLineId: d.subcontract.budgetLineId,
        cert: d.certs.find((c) => c.id === certId)!,
      };
    };

    // (a) Manager edits linked site log -> both submitted & draft cert updated_at bump; stale decide_cert fails 409
    let staleCertUpdatedAt = submittedCert.updatedAt;
    const draftUpdatedBeforeEdit = draftCert.updatedAt;
    await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.update', {
      projectId,
      siteLogId: draftLog.id,
      summary: 'Cap nhat khoi luong thuc te sau kiem tra',
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: staleCertUpdatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const afterSiteLogEdit = await reloadCertUpdatedAt(subEvidence.id, submittedCert.id);
    expect(new Date(afterSiteLogEdit.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(staleCertUpdatedAt).getTime(),
    );
    const draftAfterEdit = await reloadCertUpdatedAt(subEvidence.id, draftCert.id);
    expect(new Date(draftAfterEdit.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(draftUpdatedBeforeEdit).getTime(),
    );

    // (b) Manager attaches a photo -> pending cert updated_at bumps; stale decide_cert fails 409
    staleCertUpdatedAt = afterSiteLogEdit.cert.updatedAt;
    const managerPhotoId = randomUUID();
    const attachedPhoto = await exec<{ photo: { id: string } }>(owner, 'projects.site_log.photo_attach', {
      photoId: managerPhotoId,
      projectId,
      siteLogId: draftLog.id,
      filename: 'after-12462.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 4096,
      sha256: '3'.repeat(64),
      storageKey: `projects/${orgId}/${managerPhotoId}`,
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: staleCertUpdatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const afterPhotoAttach = await reloadCertUpdatedAt(subEvidence.id, submittedCert.id);
    expect(new Date(afterPhotoAttach.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(staleCertUpdatedAt).getTime(),
    );

    // (c) Manager updates a photo -> pending cert updated_at bumps; stale decide_cert fails 409
    staleCertUpdatedAt = afterPhotoAttach.cert.updatedAt;
    await exec(owner, 'projects.site_log.photo_update', {
      projectId,
      siteLogId: draftLog.id,
      photoId: attachedPhoto.photo.id,
      caption: 'Anh nghiem thu da cap nhat',
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: staleCertUpdatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const afterPhotoUpdate = await reloadCertUpdatedAt(subEvidence.id, submittedCert.id);
    expect(new Date(afterPhotoUpdate.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(staleCertUpdatedAt).getTime(),
    );

    // (d) Manager deletes a photo -> pending cert updated_at bumps; stale decide_cert fails 409
    staleCertUpdatedAt = afterPhotoUpdate.cert.updatedAt;
    await exec(owner, 'projects.site_log.photo_delete', {
      projectId,
      siteLogId: draftLog.id,
      photoId: attachedPhoto.photo.id,
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: staleCertUpdatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const afterPhotoDelete = await reloadCertUpdatedAt(subEvidence.id, submittedCert.id);
    expect(new Date(afterPhotoDelete.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(staleCertUpdatedAt).getTime(),
    );

    // (e) Manager publishes the linked site log -> pending cert updated_at bumps; stale decide_cert fails 409
    staleCertUpdatedAt = afterPhotoDelete.cert.updatedAt;
    const currentLogDetail = await query<{ siteLog: { updatedAt: string } }>(owner, 'projects.site_log.get', {
      projectId,
      siteLogId: draftLog.id,
    });
    await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.publish', {
      projectId,
      siteLogId: draftLog.id,
      status: 'published',
      portalVisible: true,
      expectedUpdatedAt: currentLogDetail.siteLog.updatedAt,
    });
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: staleCertUpdatedAt,
        decision: 'approve',
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );
    const afterSiteLogPublish = await reloadCertUpdatedAt(subEvidence.id, submittedCert.id);
    expect(new Date(afterSiteLogPublish.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(staleCertUpdatedAt).getTime(),
    );

    // Reloading fresh updatedAt allows approval cleanly
    const approvedEvidence = await exec<ProjectSubcontractCertDecideResult>(
      owner,
      'projects.subcontract.decide_cert',
      {
        projectId,
        subcontractId: subEvidence.id,
        certId: submittedCert.id,
        expectedUpdatedAt: afterSiteLogPublish.cert.updatedAt,
        decision: 'approve',
        recordExpense: false,
      },
    );
    expect(approvedEvidence.cert.status).toBe('approved');

    // -------------------------------------------------------------------------
    // 2. Archived budget line rejected on cert approval with recordExpense: true
    // -------------------------------------------------------------------------
    const boqArchived = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-ARCH-12462',
        name: 'Hang muc se luu tru',
        category: 'subcontractor',
        plannedAmount: '50000000.00',
      })
    ).line;
    const subArchivedBoq = (
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId,
        budgetLineId: boqArchived.id,
        vendorName: 'Nha thau BOQ Luu tru',
        title: 'Goi gan BOQ luu tru',
        contractAmount: '40000000.00',
        status: 'active',
      })
    ).subcontract;
    const certArchivedBoq = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: subArchivedBoq.id,
        claimedAmount: '15000000.00',
        status: 'submitted',
      })
    ).cert;

    // Archive the budget line after the subcontract was linked
    await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.update', {
      projectId,
      budgetLineId: boqArchived.id,
      status: 'archived',
    });

    // Approving with recordExpense: true must fail with PROJECT_BUDGET_LINE_ARCHIVED (both positive and zero netPayable) and create no expense
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subArchivedBoq.id,
        certId: certArchivedBoq.id,
        expectedUpdatedAt: certArchivedBoq.updatedAt,
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_BUDGET_LINE_ARCHIVED',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subArchivedBoq.id,
        certId: certArchivedBoq.id,
        expectedUpdatedAt: certArchivedBoq.updatedAt,
        certifiedAmount: '15000000.00',
        retentionHeld: '15000000.00',
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_BUDGET_LINE_ARCHIVED',
    );
    const archivedCheck = await reloadCertUpdatedAt(subArchivedBoq.id, certArchivedBoq.id);
    expect(archivedCheck.cert.status).toBe('submitted');
    expect(archivedCheck.cert.expenseId).toBeNull();
    const archivedExpenseCount = await admin(async (c) => {
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM ludy_projects.project_expense
          WHERE org_id = $1 AND project_id = $2 AND budget_line_id = $3`,
        [orgId, projectId, boqArchived.id],
      );
      return Number(r.rows[0]?.n ?? 0);
    });
    expect(archivedExpenseCount).toBe(0);

    // Approving with recordExpense: false still succeeds without creating an expense
    const approvedNoExpense = await exec<ProjectSubcontractCertDecideResult>(
      owner,
      'projects.subcontract.decide_cert',
      {
        projectId,
        subcontractId: subArchivedBoq.id,
        certId: certArchivedBoq.id,
        expectedUpdatedAt: certArchivedBoq.updatedAt,
        decision: 'approve',
        recordExpense: false,
      },
    );
    expect(approvedNoExpense.cert.status).toBe('approved');
    expect(approvedNoExpense.expenseId).toBeNull();

    // -------------------------------------------------------------------------
    // 3. Deleting a linked budget line bumps updated_at on subcontract & pending certs
    // -------------------------------------------------------------------------
    const boqToDelete = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-DEL-12462',
        name: 'Hang muc se xoa',
        category: 'subcontractor',
        plannedAmount: '60000000.00',
      })
    ).line;
    const subDeletedBoq = (
      await exec<ProjectSubcontractMutateResult>(owner, 'projects.subcontract.create', {
        projectId,
        budgetLineId: boqToDelete.id,
        vendorName: 'Nha thau BOQ Xoa',
        title: 'Goi gan BOQ xoa',
        contractAmount: '50000000.00',
        status: 'active',
      })
    ).subcontract;
    const certDelSubmitted = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: subDeletedBoq.id,
        claimedAmount: '12000000.00',
        status: 'submitted',
      })
    ).cert;
    const certDelDraft = (
      await exec<ProjectSubcontractCertMutateResult>(owner, 'projects.subcontract.create_cert', {
        projectId,
        subcontractId: subDeletedBoq.id,
        claimedAmount: '8000000.00',
        status: 'draft',
      })
    ).cert;
    const preDeleteSnap = await reloadCertUpdatedAt(subDeletedBoq.id, certDelSubmitted.id);
    const preDeleteDraftSnap = await reloadCertUpdatedAt(subDeletedBoq.id, certDelDraft.id);

    await exec(owner, 'projects.budget_line.delete', {
      projectId,
      budgetLineId: boqToDelete.id,
    });

    // Stale subcontract update & stale cert approval both fail with optimistic concurrency conflict
    await expectErrorCode(
      exec(owner, 'projects.subcontract.update', {
        projectId,
        subcontractId: subDeletedBoq.id,
        expectedUpdatedAt: preDeleteSnap.subUpdatedAt,
        title: 'Stale after BOQ delete',
      }),
      'PROJECT_SUBCONTRACT_STALE',
    );
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subDeletedBoq.id,
        certId: certDelSubmitted.id,
        expectedUpdatedAt: preDeleteSnap.cert.updatedAt,
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_SUBCONTRACT_CERT_STALE',
    );

    const postDeleteSnap = await reloadCertUpdatedAt(subDeletedBoq.id, certDelSubmitted.id);
    const postDeleteDraftSnap = await reloadCertUpdatedAt(subDeletedBoq.id, certDelDraft.id);
    expect(postDeleteSnap.budgetLineId).toBeNull();
    expect(new Date(postDeleteSnap.subUpdatedAt).getTime()).toBeGreaterThan(
      new Date(preDeleteSnap.subUpdatedAt).getTime(),
    );
    expect(new Date(postDeleteSnap.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(preDeleteSnap.cert.updatedAt).getTime(),
    );
    expect(new Date(postDeleteDraftSnap.cert.updatedAt).getTime()).toBeGreaterThan(
      new Date(preDeleteDraftSnap.cert.updatedAt).getTime(),
    );

    // Passing stale expectedSubcontractUpdatedAt with fresh cert updatedAt also fails PROJECT_SUBCONTRACT_STALE
    await expectErrorCode(
      exec(owner, 'projects.subcontract.decide_cert', {
        projectId,
        subcontractId: subDeletedBoq.id,
        certId: certDelSubmitted.id,
        expectedUpdatedAt: postDeleteSnap.cert.updatedAt,
        expectedSubcontractUpdatedAt: preDeleteSnap.subUpdatedAt,
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_SUBCONTRACT_STALE',
    );

    // Reloading fresh timestamps allows explicit approval (now knowing budgetLineId is null)
    const approvedUnallocated = await exec<ProjectSubcontractCertDecideResult>(
      owner,
      'projects.subcontract.decide_cert',
      {
        projectId,
        subcontractId: subDeletedBoq.id,
        certId: certDelSubmitted.id,
        expectedUpdatedAt: postDeleteSnap.cert.updatedAt,
        expectedSubcontractUpdatedAt: postDeleteSnap.subUpdatedAt,
        decision: 'approve',
        recordExpense: true,
      },
    );
    expect(approvedUnallocated.cert.status).toBe('approved');
    expect(approvedUnallocated.expenseId).toBeTruthy();
    const unallocatedExp = await admin(async (c) => {
      const r = await c.query<{ budget_line_id: string | null }>(
        `SELECT budget_line_id FROM ludy_projects.project_expense WHERE org_id = $1 AND id = $2`,
        [orgId, approvedUnallocated.expenseId],
      );
      return r.rows[0]!;
    });
    expect(unallocatedExp.budget_line_id).toBeNull();
  });
});
