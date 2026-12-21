// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 DB integration tests (#11135, docs/plan/payroll.md section 41):
// 1. Payroll budget plan CRUD across org, department, and work_location scopes, partial unique
//    active index behavior after archive, validation errors, and zero raw VND in audit_event.
// 2. 1-click baseline seeding (`hr.budget.plan.seed_baseline`): target revenue % fallback for
//    1-person OPC with no prior locked payroll run (annual + 12 monthly rows, overwrite flag)
//    and locked payroll run seeding for SMEs with an approved payroll run.
// 3. Headcount budget line CRUD, partial unique active index, totalApprovedHeadcount tracking,
//    and zero raw VND in audit_event.
// 4. Strict owner/admin-only direct table RLS (SELECT/INSERT/UPDATE/DELETE false), DB-level
//    salary-isolated `ludy_hr.manager_headcount_budget_slots(uuid, integer)` RPC &
//    `hr.budget.headcount.slots` query for L1 dept managers and branch managers with zero VND
//    exposure, plus sealed mcp_read / member_vy denial.
// 5. Cross-org & legal-entity le_scope isolation and `ludy_kernel.org_purge` cleanup.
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
  HrHeadcountSlotListResult,
  HrRunSheet,
  HrRunWritten,
  HrWorkLocationView,
  HrWritten,
  LegalEntity,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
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

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 39D S39D-1 payroll budget plans, headcount lines, manager slots RPC & org_purge (#11135)', () => {
  const dbName = `ludy_test_hr39d1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function withTenantCtx<T>(
    ctxObj: Record<string, unknown>,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ludy_tenant`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function expectSqlRejects(
    client: pg.PoolClient,
    sqlText: string,
    params: readonly unknown[],
    code: string,
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT s39d_sp');
    try {
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject({ code });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT s39d_sp');
      await client.query('RELEASE SAVEPOINT s39d_sp');
    }
  }

  async function setupMultiRoleOrg(prefix: string) {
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
    const deptMgrA = await person('deptmgra', 'Truong Phong Ky Thuat');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Kinh Doanh');
    const branchMgrQ1 = await person('branchq1', 'Quan Ly Chi Nhanh Quan 1');
    const branchMgrQ7 = await person('branchq7', 'Quan Ly Chi Nhanh Quan 7');
    const plainMember = await person('plain', 'Nhan Vien Thuong');
    const viewer = await person('viewer', 'Nguoi Xem Bao Cao');

    const { orgId } = await createOrg(rt, asMfa(owner), `Cty Stage 39D-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, branchMgrQ1, branchMgrQ7, plainMember, viewer],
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
    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: deptMgrA,
    });
    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: deptMgrB,
    });

    const locQ1 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Quan 1, TP.HCM',
      managerUserId: branchMgrQ1,
    });
    const locQ7 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Quan 7, TP.HCM',
      managerUserId: branchMgrQ7,
    });

    // Active employees across departments & branches
    const empTech1 = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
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
    const empTech2 = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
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
    const empSales1 = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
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
      deptMgrA,
      deptMgrB,
      branchMgrQ1,
      branchMgrQ7,
      plainMember,
      viewer,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      locQ1Id: locQ1.id,
      locQ1Name: locQ1.name,
      locQ7Id: locQ7.id,
      locQ7Name: locQ7.name,
      empTech1Id: empTech1.employeeId as string,
      empTech2Id: empTech2.employeeId as string,
      empSales1Id: empSales1.employeeId as string,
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('supports budget plan CRUD across org/department/work_location scopes, partial unique archive/recreate, validation & zero raw VND in audit', async () => {
    const o = await setupMultiRoleOrg('plan-crud');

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
      payrollCapVnd: '1800000000',
      targetRevenueVnd: '9000000000',
      targetPayrollPctOfRevenue: '20',
      employerBurdenIncluded: true,
      note: 'Ke hoach quy luong 2026 toan cong ty',
    });
    expect(annualOrg.plan.payrollCapVnd).toBe('1800000000.00');
    expect(annualOrg.plan.targetRevenueVnd).toBe('9000000000.00');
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
    for (const rawAmt of ['1800000000', '1950000000', '9000000000', '9500000000', '125000000', '132000000', '95000000']) {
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
    const sme = await setupMultiRoleOrg('sme-seed');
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

  it('enforces strict owner/admin RLS, salary-isolated manager_headcount_budget_slots RPC, and sealed mcp/member_vy denial', async () => {
    const o = await setupMultiRoleOrg('rbac-slots');

    // Seed an active org budget plan and 4 headcount lines across org, deptA, deptB, locQ1, locQ7
    const plan = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '2400000000',
    });

    const orgLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Ke toan tong hop',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '21500000',
      plannedStartMonth: '2026-05',
    });
    const deptALine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su Fullstack Senior',
      approvedHeadcount: 5,
      plannedMonthlyGrossVnd: '38500000',
      plannedStartMonth: '2026-06',
    });
    const deptBLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptBId,
      roleTitle: 'Chuyen vien Kinh doanh B2B',
      approvedHeadcount: 3,
      plannedMonthlyGrossVnd: '19200000',
      plannedStartMonth: '2026-06',
    });
    const locQ1Line = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      roleTitle: 'Cua hang truong Quan 1',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '27700000',
      plannedStartMonth: '2026-07',
    });
    const locQ7Line = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ7Id,
      roleTitle: 'Nhan vien Van hanh Quan 7',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '14800000',
      plannedStartMonth: '2026-07',
    });

    // Archive and recreate check + totalApprovedHeadcount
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

    // Seed 2 open job openings: 1 in deptA, 1 matching locQ1 name (and 1 closed job that must not count)
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, legal_entity_id, department_id, title, status, work_location, created_by)
       VALUES ($1, $2, $3, 'Tuyen Senior Backend', 'open', $4, $5),
              ($1, $2, $3, 'Tuyen Da Dong', 'closed', $4, $5)`,
      [o.orgId, o.legalEntityId, o.deptAId, o.locQ1Name, o.owner],
    );

    // 1. RBAC on oRPC handlers: non-admins denied on plan.* and headcount.{list,upsert,archive}
    for (const userId of [o.deptMgrA, o.branchMgrQ1, o.plainMember, o.viewer]) {
      await expect(o.query(userId, 'hr.budget.plan.list', { fiscalYear: 2026 })).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(userId, 'hr.budget.plan.upsert', { fiscalYear: 2026, scopeType: 'org', payrollCapVnd: '1000000' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(o.query(userId, 'hr.budget.headcount.list', { fiscalYear: 2026 })).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(userId, 'hr.budget.headcount.upsert', {
          fiscalYear: 2026,
          scopeType: 'org',
          roleTitle: 'Blocked',
          approvedHeadcount: 1,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. Direct SQL RLS on BOTH tables: non-admins see 0 rows and fail INSERT; DELETE false even for owner
    for (const [label, userId, role] of [
      ['deptMgrA', o.deptMgrA, 'member'],
      ['branchMgrQ1', o.branchMgrQ1, 'member'],
      ['plainMember', o.plainMember, 'member'],
      ['viewer', o.viewer, 'viewer'],
    ] as const) {
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] },
        async (client) => {
          const pRows = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE org_id = $1`, [o.orgId]);
          const hRows = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE org_id = $1`, [o.orgId]);
          expect(pRows.rows, `${label} payroll_budget_plan SELECT`).toHaveLength(0);
          expect(hRows.rows, `${label} headcount_budget_line SELECT`).toHaveLength(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_budget_plan (org_id, legal_entity_id, fiscal_year, scope_type, payroll_cap_vnd, created_by)
             VALUES ($1, $2, 2026, 'org', 1000, $3)`,
            [o.orgId, o.legalEntityId, userId],
            '42501',
            `${label} payroll_budget_plan INSERT`,
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.headcount_budget_line (org_id, legal_entity_id, fiscal_year, scope_type, role_title, approved_headcount, created_by)
             VALUES ($1, $2, 2026, 'org', 'Nope', 1, $3)`,
            [o.orgId, o.legalEntityId, userId],
            '42501',
            `${label} headcount_budget_line INSERT`,
          );
        },
      );
    }

    // Owner DELETE returns 0 rows (RESTRICTIVE DELETE policy USING (false)) and cannot spoof created_by
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const delPlan = await client.query(
          `DELETE FROM ludy_hr.payroll_budget_plan WHERE org_id = $1 AND id = $2 RETURNING id`,
          [o.orgId, plan.plan.id],
        );
        expect(delPlan.rows).toHaveLength(0);

        const delLine = await client.query(
          `DELETE FROM ludy_hr.headcount_budget_line WHERE org_id = $1 AND id = $2 RETURNING id`,
          [o.orgId, deptALine.line.id],
        );
        expect(delLine.rows).toHaveLength(0);

        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.payroll_budget_plan (org_id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, created_by)
           VALUES ($1, $2, 2026, '2026-11', 'org', 1000, $3)`,
          [o.orgId, o.legalEntityId, o.admin],
          '42501',
          'owner forged created_by rejected by INSERT RLS',
        );
      },
    );

    // 3. Salary-isolated manager slots via oRPC & raw SQL RPC
    const FORBIDDEN_SALARY_KEY_RE = /(vnd|gross|salary|wage|cap|revenue|cost|budget_min|budget_max)/i;

    // 3a. Owner sees all 5 active lines with zero salary columns
    const ownerSlots = await o.query<HrHeadcountSlotListResult>(o.owner, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(ownerSlots.scopeRole).toBe('admin');
    expect(ownerSlots.slots).toHaveLength(5);
    expect(ownerSlots.totalApprovedHeadcount).toBe(19);
    for (const slot of ownerSlots.slots) {
      for (const k of Object.keys(slot)) {
        expect(FORBIDDEN_SALARY_KEY_RE.test(k), `owner slot key ${k}`).toBe(false);
      }
    }

    // 3b. Active L1 department manager A sees ONLY deptA active lines, accurate counts, ZERO VND fields
    // Also add a second role line in deptA to verify scope-grouped remainingSlots across multi-role departments
    const deptALine2 = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su QA Automation',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '24000000',
      plannedStartMonth: '2026-08',
    });

    const deptASlots = await o.query<HrHeadcountSlotListResult>(o.deptMgrA, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(deptASlots.scopeRole).toBe('manager');
    expect(deptASlots.slots).toHaveLength(2);
    expect(deptASlots.totalApprovedHeadcount).toBe(7); // 5 + 2
    expect(deptASlots.slots[0]).toMatchObject({
      id: deptALine.line.id,
      scopeType: 'department',
      departmentId: o.deptAId,
      departmentName: 'Ky thuat San pham',
      roleTitle: 'Ky su Fullstack Senior',
      approvedHeadcount: 5,
      activeHeadcount: 2, // empTech1 + empTech2
      openJobOpeningCount: 1, // 'Tuyen Senior Backend' open; closed job excluded
      remainingSlots: 4, // (5 + 2) scope approved - 2 active - 1 open
    });
    expect(deptASlots.slots[1]).toMatchObject({
      id: deptALine2.line.id,
      roleTitle: 'Ky su QA Automation',
      approvedHeadcount: 2,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 4, // (5 + 2) scope approved - 2 active - 1 open (no false negative!)
    });
    const deptASlotsJson = JSON.stringify(deptASlots);
    expect(deptASlotsJson).not.toContain('38500000');
    expect(deptASlotsJson).not.toContain('24000000');
    expect(deptASlotsJson).not.toContain('plannedMonthlyGross');

    // Also verify raw SQL RPC columns returned to deptMgrA contain ZERO salary columns
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.deptMgrA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        const rpcRes = await client.query(
          `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
          [o.legalEntityId, 2026],
        );
        expect(rpcRes.rows).toHaveLength(2);
        expect(rpcRes.rows.map((r) => r.id)).toEqual([deptALine.line.id, deptALine2.line.id]);
        for (const col of rpcRes.fields.map((f) => f.name)) {
          expect(FORBIDDEN_SALARY_KEY_RE.test(col), `SQL RPC col ${col}`).toBe(false);
        }
      },
    );

    // 3c. Active branch manager Q1 sees ONLY locQ1 active lines, accurate counts, ZERO VND fields
    const branchQ1Slots = await o.query<HrHeadcountSlotListResult>(o.branchMgrQ1, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(branchQ1Slots.scopeRole).toBe('manager');
    expect(branchQ1Slots.slots).toHaveLength(1);
    expect(branchQ1Slots.slots[0]).toMatchObject({
      id: locQ1Line.line.id,
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      workLocationName: 'Chi nhanh Quan 1',
      roleTitle: 'Cua hang truong Quan 1',
      approvedHeadcount: 4,
      activeHeadcount: 2, // empTech1 + empTech2 have homeLocationId = locQ1
      openJobOpeningCount: 1, // open job has work_location = 'Chi nhanh Quan 1'
      remainingSlots: 1, // 4 - 2 - 1
    });
    expect(JSON.stringify(branchQ1Slots)).not.toContain('27700000');

    // Confirm deptMgrB and branchMgrQ7 see only their own single line
    const deptBSlots = await o.query<HrHeadcountSlotListResult>(o.deptMgrB, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(deptBSlots.slots.map((s) => s.id)).toEqual([deptBLine.line.id]);
    const branchQ7Slots = await o.query<HrHeadcountSlotListResult>(o.branchMgrQ7, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(branchQ7Slots.slots.map((s) => s.id)).toEqual([locQ7Line.line.id]);

    // 3d. Plain non-manager member & viewer get 403 on oRPC and 0 rows on raw SQL RPC
    for (const [userId, role] of [
      [o.plainMember, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await expect(
        o.query(userId, 'hr.budget.headcount.slots', { fiscalYear: 2026 }),
      ).rejects.toMatchObject({ status: 403 });
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] },
        async (client) => {
          const rpcRes = await client.query(
            `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
            [o.legalEntityId, 2026],
          );
          expect(rpcRes.rows).toHaveLength(0);
        },
      );
    }

    // 4. Sealed mcp_read and member_vy contexts are blocked on BOTH direct tables and SQL RPC
    for (const sealedKind of ['mcp_read', 'member_vy'] as const) {
      await withTenantCtx(
        {
          v: 1,
          org: o.orgId,
          actor: 'user',
          user: o.owner,
          role: 'owner',
          kind: sealedKind,
          le_scope: ['*'],
          flags: [],
        },
        async (client) => {
          const pRows = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE org_id = $1`, [o.orgId]);
          const hRows = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE org_id = $1`, [o.orgId]);
          const sRows = await client.query(
            `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
            [o.legalEntityId, 2026],
          );
          expect(pRows.rows, `${sealedKind} plan SELECT`).toHaveLength(0);
          expect(hRows.rows, `${sealedKind} line SELECT`).toHaveLength(0);
          expect(sRows.rows, `${sealedKind} slots RPC`).toHaveLength(0);
        },
      );
    }
  });

  it('enforces cross-org & le_scope isolation and cleans up both tables via ludy_kernel.org_purge', async () => {
    const orgA = await setupMultiRoleOrg('purge-a');
    const orgB = await setupMultiRoleOrg('purge-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(orgA.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Phap nhan Phu',
      kind: 'branch',
      taxCode: null,
      parentId: orgA.legalEntityId,
    });

    const planA = await orgA.exec<HrBudgetPlanActionResult>(orgA.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '1200000000',
    });
    const lineA = await orgA.exec<HrHeadcountLineActionResult>(orgA.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: orgA.deptAId,
      roleTitle: 'Ky su DevOps',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '32000000',
    });

    const planB = await orgB.exec<HrBudgetPlanActionResult>(orgB.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '900000000',
    });
    const lineB = await orgB.exec<HrHeadcountLineActionResult>(orgB.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Nhan su Tong hop',
      approvedHeadcount: 1,
    });

    // Cross-org isolation: orgB owner sees 0 orgA rows
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const p = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE id = $1`, [planA.plan.id]);
        const h = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE id = $1`, [lineA.line.id]);
        const s = await client.query(
          `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, 2026)`,
          [orgA.legalEntityId],
        );
        expect(p.rows).toHaveLength(0);
        expect(h.rows).toHaveLength(0);
        expect(s.rows).toHaveLength(0);
      },
    );

    // Legal-entity le_scope isolation: orgA owner scoped only to leAOther sees 0 leDefault rows
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
      async (client) => {
        const p = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE id = $1`, [planA.plan.id]);
        const h = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE id = $1`, [lineA.line.id]);
        const s = await client.query(
          `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, 2026)`,
          [orgA.legalEntityId],
        );
        expect(p.rows).toHaveLength(0);
        expect(h.rows).toHaveLength(0);
        expect(s.rows).toHaveLength(0);
      },
    );

    // Verify pg_proc search_path hardening on our new functions
    const fnRows = await adminPool.query<{ sig: string; proconfig: string[] | null }>(
      `SELECT p.oid::regprocedure::text AS sig, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_hr'
          AND p.proname IN (
            'payroll_budget_plan_write_guard',
            'payroll_budget_plan_delete_guard',
            'headcount_budget_line_write_guard',
            'headcount_budget_line_delete_guard',
            'manager_headcount_budget_slots'
          )`,
    );
    expect(fnRows.rows).toHaveLength(5);
    for (const row of fnRows.rows) {
      expect(row.proconfig, row.sig).toContain('search_path=pg_catalog, pg_temp');
    }

    // Offboard and purge orgA via ludy_kernel.org_purge; confirm orgA rows deleted and orgB intact
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39D-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.headcount_budget_line', 'ludy_hr.payroll_budget_plan']) {
      const leftA = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
      ).rows[0]?.c;
      expect(leftA, `${tbl} orgA`).toBe('0');

      const leftB = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgB.orgId])
      ).rows[0]?.c;
      expect(Number(leftB), `${tbl} orgB intact`).toBeGreaterThanOrEqual(1);
    }

    expect(planB.plan.id).toBeTruthy();
    expect(lineB.line.id).toBeTruthy();
  });
});
