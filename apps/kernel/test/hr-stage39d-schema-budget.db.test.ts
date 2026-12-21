// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 DB product flow tests (#11135, docs/plan/payroll.md section 41):
// 1. Payroll budget plan CRUD across org, department, and work_location scopes, partial unique
//    active index behavior after archive, validation errors, and zero raw VND in audit_event.
// 2. 1-click baseline seeding (`hr.budget.plan.seed_baseline`): target revenue % fallback for
//    1-person OPC with no prior locked payroll run (annual + 12 monthly rows, overwrite flag)
//    and locked payroll run seeding for SMEs with an approved payroll run.
// 3. Headcount budget line CRUD, partial unique active index, totalApprovedHeadcount tracking,
//    and zero raw VND in audit_event.
// Security invariants (RLS, manager RPC salary isolation, sealed mcp/member_vy denial,
// cross-org/le_scope isolation, pg_proc hardening, org_purge) live in
// apps/kernel/test/invariant/hr-stage39d-payroll-budget.db.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrBudgetPlanActionResult,
  HrBudgetPlanListResult,
  HrBudgetPlanSeedBaselineResult,
  HrDepartmentWritten,
  HrHeadcountLineActionResult,
  HrHeadcountLineListResult,
  HrRunSheet,
  HrRunWritten,
  HrWorkLocationView,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 39D S39D-1 payroll budget plans, baseline seeding & headcount CRUD (#11135)', () => {
  const dbName = `ludy_test_hr39d1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupSmeOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39d1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39d1.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39D');
    const admin = await person('admin', 'Quan Tri Nhan Su 39D');

    const { orgId } = await createOrg(rt, asMfa(owner), `Cty Stage 39D-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Ky thuat San pham',
      code: 'TECH',
      payFunction: 'admin',
    });
    const deptB = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh B2B',
      code: 'SALES',
      payFunction: 'sales',
    });

    const locQ1 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Quan 1, TP.HCM',
    });
    const locQ7 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Quan 7, TP.HCM',
    });

    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Ky su Frontend 1',
      departmentId: deptA.departmentId,
      homeLocationId: locQ1.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '22000000',
        region: 'I',
      },
    });
    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Ky su Backend 2',
      departmentId: deptA.departmentId,
      homeLocationId: locQ1.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '28000000',
        region: 'I',
      },
    });
    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Nhan vien Kinh doanh Q7',
      departmentId: deptB.departmentId,
      homeLocationId: locQ7.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      locQ1Id: locQ1.id,
      locQ7Id: locQ7.id,
      exec,
      query,
    };
  }

  async function setupSoleOwnerOpc(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr39d1-opc',
      subject: `opc-${tag}`,
      email: `opc-${tag}@hr39d1.test`,
      name: 'Chu OPC Mot Thanh Vien',
    });
    const { orgId } = await createOrg(rt, asMfa(owner), `OPC Stage 39D ${tag}`);
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    return { orgId, legalEntityId, owner, exec, query };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('supports budget plan CRUD across org/department/work_location scopes, partial unique archive/recreate, validation & zero raw VND in audit', async () => {
    const o = await setupSmeOrg('plan-crud');

    // Validation failures
    await expect(
      o.exec(o.owner, 'hr.budget.plan.upsert', {
        fiscalYear: 2026,
        scopeType: 'org',
        departmentId: o.deptAId,
        payrollCapVnd: '200000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_BUDGET_SCOPE_INVALID', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.budget.plan.upsert', {
        fiscalYear: 2026,
        scopeType: 'department',
        payrollCapVnd: '100000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_BUDGET_SCOPE_INVALID', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.budget.plan.upsert', {
        fiscalYear: 2026,
        periodMonth: '2027-01',
        scopeType: 'org',
        payrollCapVnd: '150000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_BUDGET_PERIOD_MISMATCH', status: 422 });

    // Create annual org plan, monthly org plan, department plan, and branch plan
    const annualOrg = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      periodMonth: null,
      scopeType: 'org',
      payrollCapVnd: '1810000000',
      targetRevenueVnd: '9050000000',
      targetPayrollPctOfRevenue: '20',
      employerBurdenIncluded: true,
      note: 'Ke hoach quy luong 2026 toan cong ty',
    });
    expect(annualOrg.plan.payrollCapVnd).toBe('1810000000.00');
    expect(annualOrg.plan.targetRevenueVnd).toBe('9050000000.00');
    expect(annualOrg.plan.targetPayrollPctOfRevenue).toBe('20.00');
    expect(annualOrg.plan.periodMonth).toBeNull();
    expect(annualOrg.plan.status).toBe('active');
    expect(annualOrg.plan.createdBy).toBe(o.owner);

    // Scope-keyed idempotent upsert updates the same active row in place
    const updatedAnnualOrg = await o.exec<HrBudgetPlanActionResult>(o.admin, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      periodMonth: null,
      scopeType: 'org',
      payrollCapVnd: '1950000000',
      targetRevenueVnd: '9500000000',
      targetPayrollPctOfRevenue: '20.5',
      note: 'Dieu chinh han muc Q2',
    });
    expect(updatedAnnualOrg.plan.id).toBe(annualOrg.plan.id);
    expect(updatedAnnualOrg.plan.payrollCapVnd).toBe('1950000000.00');

    const deptPlan = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      periodMonth: '2026-07',
      scopeType: 'department',
      departmentId: o.deptAId,
      payrollCapVnd: '125000000',
      note: 'Han muc Ky thuat T7/2026',
    });
    expect(deptPlan.plan.departmentName).toBe('Ky thuat San pham');
    expect(deptPlan.plan.workLocationName).toBeNull();

    const branchPlan = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      periodMonth: '2026-07',
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      payrollCapVnd: '95000000',
      note: 'Han muc Chi nhanh Q1 T7/2026',
    });
    expect(branchPlan.plan.workLocationName).toBe('Chi nhanh Quan 1');
    expect(branchPlan.plan.departmentName).toBeNull();

    // Archive deptPlan and verify a brand-new active plan can be created on the exact same scope
    const archived = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.archive', {
      id: deptPlan.plan.id,
    });
    expect(archived.plan.status).toBe('archived');

    const recreatedDeptPlan = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      periodMonth: '2026-07',
      scopeType: 'department',
      departmentId: o.deptAId,
      payrollCapVnd: '132000000',
    });
    expect(recreatedDeptPlan.plan.id).not.toBe(deptPlan.plan.id);
    expect(recreatedDeptPlan.plan.status).toBe('active');

    // List filters
    const activeOnly = await o.query<HrBudgetPlanListResult>(o.owner, 'hr.budget.plan.list', {
      fiscalYear: 2026,
    });
    expect(activeOnly.plans).toHaveLength(3);

    const withArchived = await o.query<HrBudgetPlanListResult>(o.owner, 'hr.budget.plan.list', {
      fiscalYear: 2026,
      departmentId: o.deptAId,
      includeArchived: true,
    });
    expect(withArchived.plans).toHaveLength(2);
    expect(withArchived.plans.map((p) => p.status).sort()).toEqual(['active', 'archived']);

    // Verify ZERO raw VND amounts leaked into ludy_kernel.audit_event
    const audits = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command LIKE 'hr.budget.plan.%'`,
      [o.orgId],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(5);
    const serializedAudit = JSON.stringify(audits.rows);
    for (const rawAmt of ['1810000000', '1950000000', '9050000000', '9500000000', '125000000', '132000000', '95000000']) {
      expect(serializedAudit).not.toContain(rawAmt);
    }
  });

  it('seeds baseline budget plans in 1 click for 1-person OPC (target revenue %) and SME (locked payroll run)', async () => {
    // 1. 1-person OPC with no prior payroll run
    const opc = await setupSoleOwnerOpc('opc-seed');

    await expect(
      opc.exec(opc.owner, 'hr.budget.plan.seed_baseline', {
        fiscalYear: 2026,
        mode: 'annual_org',
      }),
    ).rejects.toMatchObject({ code: 'HR_BUDGET_BASELINE_SOURCE_REQUIRED', status: 422 });

    const annualSeed = await opc.exec<HrBudgetPlanSeedBaselineResult>(
      opc.owner,
      'hr.budget.plan.seed_baseline',
      {
        fiscalYear: 2026,
        mode: 'annual_org',
        targetRevenueVnd: '200000000',
        targetPayrollPctOfRevenue: '25',
        growthBufferPct: '10',
      },
    );
    // 200M * 25% = 50M/month; +10% buffer = 55M/month; annual = 660M
    expect(annualSeed.sourceKind).toBe('target_revenue_pct');
    expect(annualSeed.sourcePayrollRunMonth).toBeNull();
    expect(annualSeed.baselineMonthlyCapVnd).toBe('55000000.00');
    expect(annualSeed.createdCount).toBe(1);
    expect(annualSeed.updatedCount).toBe(0);
    expect(annualSeed.skippedCount).toBe(0);
    expect(annualSeed.plans).toHaveLength(1);
    expect(annualSeed.plans[0]!.payrollCapVnd).toBe('660000000.00');
    expect(annualSeed.plans[0]!.targetRevenueVnd).toBe('2400000000.00');

    // Re-run without overwriteExisting skips existing active row
    const skippedSeed = await opc.exec<HrBudgetPlanSeedBaselineResult>(
      opc.owner,
      'hr.budget.plan.seed_baseline',
      {
        fiscalYear: 2026,
        mode: 'annual_org',
        targetRevenueVnd: '300000000',
        targetPayrollPctOfRevenue: '25',
        overwriteExisting: false,
      },
    );
    expect(skippedSeed.createdCount).toBe(0);
    expect(skippedSeed.skippedCount).toBe(1);
    expect(skippedSeed.plans[0]!.payrollCapVnd).toBe('660000000.00');

    // Monthly mode seeds 12 rows (2026-01 .. 2026-12), then overwriteExisting updates all 12
    const monthlySeed = await opc.exec<HrBudgetPlanSeedBaselineResult>(
      opc.owner,
      'hr.budget.plan.seed_baseline',
      {
        fiscalYear: 2026,
        mode: 'monthly_org',
        fallbackMonthlyCapVnd: '40000000',
        growthBufferPct: '0',
      },
    );
    expect(monthlySeed.sourceKind).toBe('manual_cap');
    expect(monthlySeed.createdCount).toBe(12);
    expect(monthlySeed.plans).toHaveLength(12);
    expect(monthlySeed.plans[0]!.periodMonth).toBe('2026-01');
    expect(monthlySeed.plans[11]!.periodMonth).toBe('2026-12');
    expect(monthlySeed.plans[0]!.payrollCapVnd).toBe('40000000.00');

    const overwriteMonthly = await opc.exec<HrBudgetPlanSeedBaselineResult>(
      opc.owner,
      'hr.budget.plan.seed_baseline',
      {
        fiscalYear: 2026,
        mode: 'monthly_org',
        fallbackMonthlyCapVnd: '45000000',
        overwriteExisting: true,
      },
    );
    expect(overwriteMonthly.updatedCount).toBe(12);
    expect(overwriteMonthly.plans[0]!.payrollCapVnd).toBe('45000000.00');

    // 2. SME with a locked (approved) payroll run
    const sme = await setupSmeOrg('sme-seed');
    const run = await sme.exec<HrRunWritten>(sme.owner, 'hr.payroll.run.open', {
      month: '2026-04',
      legalEntityId: sme.legalEntityId,
    });
    const sheet = await sme.query<HrRunSheet>(sme.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    await sme.exec<HrRunWritten>(sme.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: sheet.fingerprint,
      acceptFlags: true,
    });

    const expectedRunEmployerCost = (
      await adminPool.query<{ total: string }>(
        `SELECT COALESCE(SUM(employer_cost), 0)::text AS total
           FROM ludy_hr.payroll_line
          WHERE org_id = $1 AND run_id = $2 AND status != 'refused'`,
        [sme.orgId, run.runId],
      )
    ).rows[0]!.total;
    const expectedBuffered = money(expectedRunEmployerCost)
      .times(money('105'))
      .div(money('100'))
      .toDecimalPlaces(0)
      .toFixed(2);

    const smeSeed = await sme.exec<HrBudgetPlanSeedBaselineResult>(
      sme.owner,
      'hr.budget.plan.seed_baseline',
      {
        fiscalYear: 2026,
        mode: 'monthly_org',
        growthBufferPct: '5',
      },
    );
    expect(smeSeed.sourceKind).toBe('locked_payroll_run');
    expect(smeSeed.sourcePayrollRunMonth).toBe('2026-04');
    expect(smeSeed.baselineMonthlyCapVnd).toBe(expectedBuffered);
    expect(smeSeed.createdCount).toBe(12);
    expect(smeSeed.plans[0]!.payrollCapVnd).toBe(expectedBuffered);
  });

  it('supports headcount budget line CRUD, partial unique archive/recreate, totalApprovedHeadcount & zero raw VND in audit', async () => {
    const o = await setupSmeOrg('hc-crud');

    const orgLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Ke toan tong hop',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '21500000',
      plannedStartMonth: '2026-05',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su Fullstack Senior',
      approvedHeadcount: 5,
      plannedMonthlyGrossVnd: '38500000',
      plannedStartMonth: '2026-06',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptBId,
      roleTitle: 'Chuyen vien Kinh doanh B2B',
      approvedHeadcount: 3,
      plannedMonthlyGrossVnd: '19200000',
      plannedStartMonth: '2026-06',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      roleTitle: 'Cua hang truong Quan 1',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '27700000',
      plannedStartMonth: '2026-07',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ7Id,
      roleTitle: 'Nhan vien Van hanh Quan 7',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '14800000',
      plannedStartMonth: '2026-07',
    });

    const listBeforeArchive = await o.query<HrHeadcountLineListResult>(o.owner, 'hr.budget.headcount.list', {
      fiscalYear: 2026,
    });
    expect(listBeforeArchive.totalApprovedHeadcount).toBe(18);
    expect(listBeforeArchive.lines).toHaveLength(5);

    const archivedOrgLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.archive', {
      id: orgLine.line.id,
    });
    expect(archivedOrgLine.line.status).toBe('archived');

    const recreatedOrgLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Ke toan tong hop',
      approvedHeadcount: 5,
      plannedMonthlyGrossVnd: '22500000',
      plannedStartMonth: '2026-05',
    });
    expect(recreatedOrgLine.line.id).not.toBe(orgLine.line.id);

    const listAfterRecreate = await o.query<HrHeadcountLineListResult>(o.owner, 'hr.budget.headcount.list', {
      fiscalYear: 2026,
    });
    expect(listAfterRecreate.totalApprovedHeadcount).toBe(19);
    expect(listAfterRecreate.lines).toHaveLength(5);

    // Verify ZERO plannedMonthlyGrossVnd raw numbers leaked into ludy_kernel.audit_event
    const hcAudits = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command LIKE 'hr.budget.headcount.%'`,
      [o.orgId],
    );
    const serializedHcAudit = JSON.stringify(hcAudits.rows);
    for (const rawAmt of ['21500000', '22500000', '38500000', '19200000', '27700000', '14800000']) {
      expect(serializedHcAudit).not.toContain(rawAmt);
    }
  });
});
