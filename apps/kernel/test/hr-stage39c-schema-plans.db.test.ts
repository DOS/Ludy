// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C S39C-1 DB integration tests (#10855, docs/plan/payroll.md section 40):
// 1. Zero-setup Vietnam SME commission presets, plan upsert/archive across entity/department/employee
//    scopes, validation of progressive and quota-attainment tiers, and role enforcement.
// 2. Manual commission statement CRUD (flat, cumulative progressive brackets, quota attainment,
//    multi-rep splitPct, linked clawback, adjustment), Art. 102 zero-VND payroll floor summary,
//    and cancel/reject/approve lifecycle.
// 3. Department-manager (L1) isolation and rep self-service isolation with zero salary exposure,
//    plus anti-self-approval in multi-approver orgs vs sole-owner 1-person OPC self-approval.
// 4. Lock-ordered monotonic created_at under concurrent/sequential manual creates, PDPL erasure
//    flow preserving accounting totals & CRM order number, and ludy_kernel.org_purge cleanup.
//    (Direct SQL DELETE denial, cross-org/le_scope/sealed RLS, anti-duplicate unique indexes,
//    and approved/sync immutability security assertions live in test/invariant/hr-stage39c-sales-commission.db.test.ts.)
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCommissionPlanActionResult,
  HrCommissionPlanListResult,
  HrCommissionStatementActionResult,
  HrCommissionStatementListResult,
  HrDepartmentWritten,
  HrSelfCommissionStatementListResult,
  HrWritten,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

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

suite('HR Stage 39C S39C-1 sales commission schema, plans, statements, PDPL & org_purge (#10855)', () => {
  const dbName = `ludy_test_hr39c1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupMultiUserOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39c1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39c1.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const deptMgrA = await person('deptmgra', 'Truong Phong Kinh Doanh A');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Kinh Doanh B');
    const repA = await person('repa', 'Nguyen Van Sales A');
    const repB = await person('repb', 'Tran Thi Sales B');
    const plainMember = await person('plain', 'Thanh Vien Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39C-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, repA, repB, plainMember, viewer],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Nam',
      code: 'KD-MN',
      payFunction: 'sales',
    });
    const deptB = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Bac',
      code: 'KD-MB',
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

    const empA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van Sales A',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: repA });

    const empB = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Sales B',
      departmentId: deptB.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '18000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: repB });

    const empMgrA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Truong Phong Kinh Doanh A',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '24000000',
        region: 'I',
      },
    });
    const empMgrAId = empMgrA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empMgrAId, userId: deptMgrA });

    const leRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
      [orgId],
    );
    const legalEntityId = leRow.rows[0]!.id;

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      deptMgrA,
      deptMgrB,
      repA,
      repB,
      plainMember,
      viewer,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      empAId,
      empBId,
      empMgrAId,
      exec,
      query,
    };
  }

  async function setupSoleOwnerOpc() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr39c1-opc',
      subject: `opc-${tag}`,
      email: `opc-${tag}@hr39c1.test`,
      name: 'Chu OPC Mot Thanh Vien',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `OPC Stage 39C ${tag}`);
    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Chu OPC Mot Thanh Vien',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '25000000',
        region: 'I',
      },
    });
    const empOwnerId = empOwner.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });
    return { orgId, owner, empOwnerId, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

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
      const rootPool = new pg.Client({ connectionString: ADMIN });
      await rootPool.connect();
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('provides zero-setup VN SME presets, supports plan CRUD & archiving, and enforces validation/roles', async () => {
    const o = await setupMultiUserOrg();

    // Zero-setup defaults before any plan is saved
    const initial = await o.query<HrCommissionPlanListResult>(o.owner, 'hr.commission.plan.list', {});
    expect(initial.usingDefaults).toBe(true);
    expect(initial.items).toHaveLength(0);
    expect(initial.presets.map((p) => p.code)).toEqual([
      'vn_sme_flat_3pct',
      'vn_sme_progressive_3tier',
      'vn_sme_quota_attainment',
    ]);

    // Non-managers cannot upsert plans
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.plan.upsert', {
        name: 'Unauthorized',
        presetKind: 'flat_rate',
        flatRatePct: '3',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Invalid tier rule and invalid date range rejected cleanly
    await expect(
      o.exec(o.owner, 'hr.commission.plan.upsert', {
        name: 'Broken progressive',
        presetKind: 'progressive_tiers',
        tiers: [
          { minVnd: '0', maxVnd: '100000000', ratePct: '2' },
          { minVnd: '120000000', maxVnd: null, ratePct: '4' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_PLAN_INVALID_RULE', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.commission.plan.upsert', {
        name: 'Bad dates',
        presetKind: 'flat_rate',
        flatRatePct: '3',
        effectiveFrom: '2026-12-31',
        effectiveTo: '2026-01-01',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_PLAN_DATES_INVALID', status: 422 });

    // Setting both departmentId and employeeId on the same plan is rejected cleanly
    await expect(
      o.exec(o.owner, 'hr.commission.plan.upsert', {
        name: 'Invalid combined scope',
        presetKind: 'flat_rate',
        flatRatePct: '4',
        departmentId: o.deptAId,
        employeeId: o.empBId,
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_PLAN_INVALID_RULE', status: 422 });

    // Upsert entity default flat plan, dept progressive plan, and employee quota plan
    const entityPlan = await o.exec<HrCommissionPlanActionResult>(
      o.owner,
      'hr.commission.plan.upsert',
      {
        name: 'Hoa hong mac dinh 3%',
        presetKind: 'flat_rate',
        flatRatePct: '3.000',
        isDefault: true,
      },
    );
    expect(entityPlan.active).toBe(true);
    expect(entityPlan.isDefault).toBe(true);

    const deptPlan = await o.exec<HrCommissionPlanActionResult>(
      o.owner,
      'hr.commission.plan.upsert',
      {
        name: 'Bac thang Mien Nam',
        presetKind: 'progressive_tiers',
        departmentId: o.deptAId,
        tiers: [
          { minVnd: '0', maxVnd: '100000000', ratePct: '2.000' },
          { minVnd: '100000000', maxVnd: '300000000', ratePct: '4.000' },
          { minVnd: '300000000', maxVnd: null, ratePct: '6.000' },
        ],
      },
    );
    expect(deptPlan.departmentId).toBe(o.deptAId);

    const empPlan = await o.exec<HrCommissionPlanActionResult>(
      o.owner,
      'hr.commission.plan.upsert',
      {
        name: 'Chi tieu rieng Sales B',
        presetKind: 'quota_attainment',
        employeeId: o.empBId,
        tiers: [
          { minAttainmentPct: '80', maxAttainmentPct: '100', ratePct: '2' },
          { minAttainmentPct: '100', maxAttainmentPct: '120', ratePct: '4' },
          { minAttainmentPct: '120', maxAttainmentPct: null, ratePct: '6' },
        ],
        note: 'Ghi chu rieng cho Sales B',
      },
    );
    expect(empPlan.employeeId).toBe(o.empBId);

    // Dept A manager sees only entity default + Dept A plan (NOT Sales B's personal plan)
    const mgrPlans = await o.query<HrCommissionPlanListResult>(
      o.deptMgrA,
      'hr.commission.plan.list',
      {},
    );
    expect(mgrPlans.items.map((p) => p.id).sort()).toEqual(
      [entityPlan.planId, deptPlan.planId].sort(),
    );

    // Rep A sees entity default + Dept A plan; Rep B sees entity default + own plan (NOT Dept A plan)
    const repAPlans = await o.query<HrCommissionPlanListResult>(
      o.repA,
      'hr.commission.plan.list',
      {},
    );
    expect(repAPlans.items.map((p) => p.id).sort()).toEqual(
      [entityPlan.planId, deptPlan.planId].sort(),
    );
    const repBPlans = await o.query<HrCommissionPlanListResult>(
      o.repB,
      'hr.commission.plan.list',
      {},
    );
    expect(repBPlans.items.map((p) => p.id).sort()).toEqual(
      [entityPlan.planId, empPlan.planId].sort(),
    );

    // Archive and verify hidden unless includeInactive = true
    const archived = await o.exec<HrCommissionPlanActionResult>(
      o.owner,
      'hr.commission.plan.archive',
      { planId: empPlan.planId },
    );
    expect(archived.active).toBe(false);

    const activeOnly = await o.query<HrCommissionPlanListResult>(
      o.owner,
      'hr.commission.plan.list',
      {},
    );
    expect(activeOnly.items.some((p) => p.id === empPlan.planId)).toBe(false);
    const withInactive = await o.query<HrCommissionPlanListResult>(
      o.owner,
      'hr.commission.plan.list',
      { includeInactive: true },
    );
    expect(withInactive.items.some((p) => p.id === empPlan.planId && !p.active)).toBe(true);

    // Explicit planId pointing to archived plan or another department's plan is rejected
    await expect(
      o.exec(o.owner, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        planId: empPlan.planId,
        grossRevenueVnd: '50000000',
        quotaTargetVnd: '100000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_PLAN_NOT_FOUND', status: 404 });

    await expect(
      o.exec(o.owner, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        planId: deptPlan.planId,
        grossRevenueVnd: '50000000',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_PLAN_NOT_FOUND', status: 404 });

    // Expired active plan is skipped on effective date; falls back to zero-setup 3% flat preset
    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Expired 10% plan for Dept B',
      presetKind: 'flat_rate',
      flatRatePct: '10.000',
      departmentId: o.deptBId,
      effectiveFrom: '2025-01-01',
      effectiveTo: '2025-12-31',
    });
    const expiredFallback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        orderDate: '2026-11-10',
        grossRevenueVnd: '10000000',
      },
    );
    expect(expiredFallback.effectiveRatePct).toBe('3.000');
    expect(expiredFallback.commissionAmountVnd).toBe('300000.00');
  });

  it('computes cumulative progressive, quota, split, clawback, and Art. 102 floor; enforces L1 dept scope, self-service isolation, and anti-self-approval', async () => {
    const o = await setupMultiUserOrg();

    // Dept A progressive plan (2% / 4% / 6%)
    await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Bac thang Dept A',
      presetKind: 'progressive_tiers',
      departmentId: o.deptAId,
      tiers: [
        { minVnd: '0', maxVnd: '100000000', ratePct: '2' },
        { minVnd: '100000000', maxVnd: '300000000', ratePct: '4' },
        { minVnd: '300000000', maxVnd: null, ratePct: '6' },
      ],
    });

    // Line 1 for Rep A: 80M @ 2% = 1,600,000 VND
    const line1 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-2026-001',
        orderDate: '2026-11-05',
        grossRevenueVnd: '80000000',
        note: 'Don hang thang 11 dot 1',
      },
    );
    expect(line1.commissionAmountVnd).toBe('1600000.00');
    expect(line1.effectiveRatePct).toBe('2.000');
    expect(line1.status).toBe('draft');

    // Line 2 for Rep A: 270M gross with 100% split -> auto-cumulates 80M prior -> spans 2%/4%/6% = 11,400,000 VND
    const line2 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-2026-002',
        orderDate: '2026-11-18',
        grossRevenueVnd: '270000000',
      },
    );
    expect(line2.commissionAmountVnd).toBe('11400000.00');
    expect(line2.effectiveRatePct).toBe('4.222');

    // Rep B has no dept/emp plan -> zero-setup 3% flat fallback with 50% split on 100M = 1,500,000 VND
    const lineB = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        sourceOrderNumber: 'SO-2026-B1',
        grossRevenueVnd: '100000000',
        splitPct: '50',
      },
    );
    expect(lineB.commissionAmountVnd).toBe('1500000.00');
    expect(lineB.effectiveRatePct).toBe('3.000');

    // Reverse-ordering guard: cannot reject or cancel earlier draft line1 while later draft line2 exists
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.reject', {
        lineId: line1.lineId,
        decisionNote: 'Thu tu sai',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_INVALID_STATE', status: 409 });

    await expect(
      o.exec(o.owner, 'hr.commission.statement.cancel', { lineId: line1.lineId }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_INVALID_STATE', status: 409 });

    // Anti-self-approval: owner created line1 in a multi-approver org (owner + admin) -> cannot approve own created line
    await expect(
      o.exec(o.owner, 'hr.commission.statement.approve', { lineId: line1.lineId }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Dept A manager approves line1 (L1 authority) -> succeeds, and cannot touch Dept B's lineB
    const approved1 = await o.exec<HrCommissionStatementActionResult>(
      o.deptMgrA,
      'hr.commission.statement.approve',
      { lineId: line1.lineId, decisionNote: 'Xac nhan da thu tien' },
    );
    expect(approved1.status).toBe('approved');
    expect(approved1.selfApproved).toBe(false);

    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.approve', { lineId: lineB.lineId }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_LINE_NOT_FOUND', status: 404 });

    await expect(
      o.query(o.deptMgrA, 'hr.commission.statement.list', { departmentId: o.deptBId }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_DEPARTMENT_FORBIDDEN', status: 403 });

    // Dept A manager list sees ONLY Dept A lines, and zero salary/baseWage fields leak
    const mgrList = await o.query<HrCommissionStatementListResult>(
      o.deptMgrA,
      'hr.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    expect(mgrList.items.map((i) => i.id).sort()).toEqual([line1.lineId, line2.lineId].sort());
    expect(mgrList.items[0]?.employeeName).toBe('Nguyen Van Sales A');
    const serializedMgr = JSON.stringify(mgrList);
    expect(serializedMgr).not.toContain('15000000');
    expect(serializedMgr).not.toContain('baseWage');
    expect(serializedMgr).not.toContain('Tran Thi Sales B');

    // Dept A manager rejects line2
    const rejected2 = await o.exec<HrCommissionStatementActionResult>(
      o.deptMgrA,
      'hr.commission.statement.reject',
      { lineId: line2.lineId, decisionNote: 'Sai ngay ghi nhan' },
    );
    expect(rejected2.status).toBe('rejected');

    // Linked clawback against approved line1 (50% refund -> -800,000 VND) + duplicate clawback rejected
    const clawback1 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: line1.lineId,
        refundRatioPct: '50',
        note: 'Khach hoan 50% don SO-2026-001',
      },
    );
    expect(clawback1.commissionAmountVnd).toBe('-800000.00');

    await expect(
      o.exec(o.owner, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: line1.lineId,
        refundRatioPct: '50',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_DUPLICATE_LINE', status: 409 });

    // Standalone heavy clawback (-2,000,000 VND) approved by admin to trigger Art. 102 zero-VND payroll floor
    const bigClawback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        lineKind: 'clawback',
        commissionAmountVnd: '-2000000',
        note: 'Hoan tru don thang truoc',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: clawback1.lineId });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: bigClawback.lineId });

    // Rep A self-service sees ONLY own lines, applicable Dept A plan, and Art. 102 floor summary
    // Approved net = +1,600,000 - 800,000 - 2,000,000 = -1,200,000 -> payable 0, carryover 1,200,000
    const selfA = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    expect(selfA.employeeId).toBe(o.empAId);
    expect(selfA.activePlan?.departmentId).toBe(o.deptAId);
    expect(selfA.items.every((i) => i.employeeId === o.empAId)).toBe(true);
    // Server-aggregated eligibleRevenueVnd counts active (draft + approved) commission lines only:
    // line1 (80,000,000 approved) is included; line2 (rejected) and clawbacks are excluded.
    expect(selfA.summary.eligibleRevenueVnd).toBe('80000000');
    expect(selfA.summary.grossCommissionVnd).toBe('1600000');
    expect(selfA.summary.totalClawbackVnd).toBe('-2800000');
    expect(selfA.summary.rawNetVnd).toBe('-1200000');
    expect(selfA.summary.payableCommissionVnd).toBe('0');
    expect(selfA.summary.carryoverClawbackVnd).toBe('1200000');
    expect(selfA.summary.art102FloorApplied).toBe(true);
    expect(JSON.stringify(selfA)).not.toContain('Tran Thi Sales B');
    expect(JSON.stringify(selfA)).not.toContain('15000000');

    // Beneficiary self-rejection guard: deptMgrA cannot reject a draft clawback created against themselves
    const mgrClawback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empMgrAId,
        lineKind: 'clawback',
        commissionAmountVnd: '-500000',
        note: 'Hoan tru truong phong A',
      },
    );
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.reject', {
        lineId: mgrClawback.lineId,
        decisionNote: 'Tu choi khau tru cua chinh minh',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });
    await o.exec(o.owner, 'hr.commission.statement.cancel', { lineId: mgrClawback.lineId });

    // Draft line for Rep B can be cancelled by owner cleanly before any later line exists
    const cancelledB = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.cancel',
      { lineId: lineB.lineId },
    );
    expect(cancelledB.status).toBe('cancelled');

    // Multi-employee Art. 102 summary isolation: approve a Rep B line (+1,500,000 VND) and confirm
    // Rep A's -1,200,000 excess clawback does NOT reduce Rep B's payable commission in org-wide summary
    const lineBApproved = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empBId,
        sourceOrderNumber: 'SO-2026-B2',
        grossRevenueVnd: '50000000',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: lineBApproved.lineId });
    const orgList = await o.query<HrCommissionStatementListResult>(
      o.owner,
      'hr.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    // line1 (80M approved) + lineBApproved (50M approved) = 130M; rejected line2 & cancelled lineB excluded
    expect(orgList.summary.eligibleRevenueVnd).toBe('130000000');
    expect(orgList.summary.grossCommissionVnd).toBe('3100000');
    expect(orgList.summary.totalClawbackVnd).toBe('-2800000');
    expect(orgList.summary.payableCommissionVnd).toBe('1500000');
    expect(orgList.summary.carryoverClawbackVnd).toBe('1200000');
    expect(orgList.summary.art102FloorApplied).toBe(true);

    // Pagination limit only trims items; summary (including eligibleRevenueVnd) still aggregates ALL matching lines
    const orgListLimited = await o.query<HrCommissionStatementListResult>(
      o.owner,
      'hr.commission.statement.list',
      { periodMonth: '2026-11', limit: 1 },
    );
    expect(orgListLimited.items).toHaveLength(1);
    expect(orgListLimited.summary).toEqual(orgList.summary);
    expect(orgListLimited.summary.eligibleRevenueVnd).toBe('130000000');

    // Stage 39C #11102: all-months self statement with pagination limit=1 still returns exact
    // server-aggregated eligibleRevenueVnd across ALL matching active (draft + approved) commission rows
    const repAOctDraft = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-2026-1001',
        grossRevenueVnd: '45000000',
      },
    );
    const selfAllLimited = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { limit: 1 },
    );
    expect(selfAllLimited.items).toHaveLength(1);
    // 80,000,000 (2026-11 approved) + 45,000,000 (2026-10 draft) = 125,000,000
    expect(selfAllLimited.summary.eligibleRevenueVnd).toBe('125000000');

    // Stage 39C #11102: non-beneficiary draft creator (owner) CAN reject their own created draft line
    // for another employee (matching UI canRejectCommissionLine); rejecting cleans up the draft cleanly
    const rejectedOctByCreator = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.reject',
      { lineId: repAOctDraft.lineId, decisionNote: 'Tao nham ky thang' },
    );
    expect(rejectedOctByCreator.status).toBe('rejected');

    // Once rejected, repAOctDraft is excluded from server-aggregated eligibleRevenueVnd
    const selfAllAfterReject = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { limit: 1 },
    );
    expect(selfAllAfterReject.summary.eligibleRevenueVnd).toBe('80000000');

    // Unlinked member gets 403 HR_SELF_NOT_LINKED
    await expect(
      o.query(o.plainMember, 'hr.self.commission.statement.list', {}),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    // audit_event carries zero raw VND amounts or free-text PII notes

    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command LIKE 'hr.commission.%'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThan(0);
    for (const r of auditRows.rows) {
      expect(r.detail).not.toContain('1600000');
      expect(r.detail).not.toContain('11400000');
      expect(r.detail).not.toContain('SO-2026-001');
      expect(r.detail).not.toContain('Don hang thang 11');
    }

    // Sole-owner 1-person OPC self-approval succeeds with selfApproved = true
    const opc = await setupSoleOwnerOpc();
    const opcLine = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: opc.empOwnerId,
        grossRevenueVnd: '50000000',
      },
    );
    const opcApproved = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.approve',
      { lineId: opcLine.lineId },
    );
    expect(opcApproved.status).toBe('approved');
    expect(opcApproved.selfApproved).toBe(true);
  });

  it('handles lock-ordered progressive creation, PDPL erasure flow, and org_purge cleanup', async () => {
    const o1 = await setupMultiUserOrg();

    // Employee-scoped plan + approved manual line + draft line + simulated CRM order line + clawback
    const empPlan = await o1.exec<HrCommissionPlanActionResult>(
      o1.owner,
      'hr.commission.plan.upsert',
      {
        name: 'Chinh sach rieng Rep A',
        presetKind: 'flat_rate',
        flatRatePct: '4',
        employeeId: o1.empAId,
        note: 'Ghi chu nhay cam PDPL cua Rep A',
      },
    );

    const approvedLine = await o1.exec<HrCommissionStatementActionResult>(
      o1.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o1.empAId,
        sourceOrderNumber: 'MANUAL-REF-A1',
        grossRevenueVnd: '25000000',
        note: 'Ghi chu thu cong PDPL',
      },
    );
    await o1.exec(o1.admin, 'hr.commission.statement.approve', {
      lineId: approvedLine.lineId,
      decisionNote: 'Ghi chu duyet PDPL',
    });

    const draftLine = await o1.exec<HrCommissionStatementActionResult>(
      o1.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o1.empAId,
        sourceOrderNumber: 'MANUAL-DRAFT-A2',
        grossRevenueVnd: '10000000',
        note: 'Dong nhap se bi huy khi xoa PDPL',
      },
    );

    // Lock-ordered created_at stays strictly monotonic across consecutive inserts
    const tsOrder = await adminPool.query<{ id: string }>(
      `SELECT id
         FROM ludy_hr.commission_statement_line
        WHERE org_id = $1 AND id IN ($2, $3)
        ORDER BY created_at ASC`,
      [o1.orgId, approvedLine.lineId, draftLine.lineId],
    );
    expect(tsOrder.rows.map((r) => r.id)).toEqual([approvedLine.lineId, draftLine.lineId]);

    // Seed a CRM-sourced approved line & linked clawback directly to verify CRM order-number
    // retention on PDPL erase and self-FK org_purge cleanup
    const orderId = randomUUID();
    const crmLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, note, decision_note, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-10', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-CRM-9001', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', 'Ghi chu CRM PDPL', 'Duyet CRM PDPL', $8, now(), $9
       )`,
      [o1.orgId, crmLineId, o1.legalEntityId, o1.empAId, empPlan.planId, o1.deptAId, orderId, o1.admin, o1.owner],
    );

    const crmClawback = await o1.exec<HrCommissionStatementActionResult>(
      o1.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o1.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: crmLineId,
        refundRatioPct: '25',
      },
    );
    await o1.exec(o1.admin, 'hr.commission.statement.approve', { lineId: crmClawback.lineId });

    // 1. PDPL erasure (`hr.payroll.employee.erase`): end employee, push ended_on > 10 years ago so retention passes
    await o1.exec(o1.owner, 'hr.payroll.employee.end', {
      employeeId: o1.empAId,
      endedOn: '2026-10-20',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date,
              updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o1.orgId, o1.empAId],
    );

    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.empAId });

    // Employee-scoped plan is deactivated and note scrubbed
    const planAfterErase = await adminPool.query<{ active: boolean; note: string | null }>(
      `SELECT active, note FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2`,
      [o1.orgId, empPlan.planId],
    );
    expect(planAfterErase.rows[0]).toEqual({ active: false, note: null });

    // Statement lines: draft cancelled with cancelled_by preserved, manual source_order_number/notes redacted, CRM order number & totals preserved
    const linesAfterErase = await adminPool.query<{
      id: string;
      status: string;
      source_kind: string;
      source_order_number: string | null;
      commission_amount_vnd: string;
      note: string | null;
      decision_note: string | null;
      cancelled_by: string | null;
    }>(
      `SELECT id, status, source_kind, source_order_number, commission_amount_vnd::text, note, decision_note, cancelled_by
         FROM ludy_hr.commission_statement_line
        WHERE org_id = $1 AND employee_id = $2`,
      [o1.orgId, o1.empAId],
    );
    const byId = new Map(linesAfterErase.rows.map((r) => [r.id, r]));
    expect(byId.get(approvedLine.lineId)).toEqual({
      id: approvedLine.lineId,
      status: 'approved',
      source_kind: 'manual_batch',
      source_order_number: null,
      commission_amount_vnd: '1000000.00',
      note: null,
      decision_note: null,
      cancelled_by: null,
    });
    expect(byId.get(draftLine.lineId)).toEqual({
      id: draftLine.lineId,
      status: 'cancelled',
      source_kind: 'manual_batch',
      source_order_number: null,
      commission_amount_vnd: '400000.00',
      note: null,
      decision_note: null,
      cancelled_by: o1.owner,
    });
    expect(byId.get(crmLineId)).toEqual({
      id: crmLineId,
      status: 'approved',
      source_kind: 'crm_sales_order',
      source_order_number: 'SO-CRM-9001',
      commission_amount_vnd: '2000000.00',
      note: null,
      decision_note: null,
      cancelled_by: null,
    });

    // 3. `ludy_kernel.org_purge` cleans up both tables (including parent + child self-FK clawback rows)
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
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

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 39C-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.commission_statement_line', 'ludy_hr.commission_plan']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o1.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });

  it('acquires employee advisory lock before FOR UPDATE in commissionPlanUpsert updates and L1 commissionStatementReject (#10953)', async () => {
    const o = await setupMultiUserOrg();

    async function runWithHeldEmployeeLock<T>(
      employeeId: string,
      action: () => Promise<T>,
      assertWhileBlocked: (lockClient: pg.PoolClient) => Promise<void>,
    ): Promise<T> {
      const lockClient = await adminPool.connect();
      let inTx = false;
      let broken = false;
      let settled = false;
      let actionPromise: Promise<T> | undefined;
      try {
        await lockClient.query('BEGIN');
        inTx = true;
        const pidRes = await lockClient.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid');
        const holderPid = pidRes.rows[0]!.pid;
        const lockKey = `hr_emp_erase:${o.orgId.toLowerCase()}:${employeeId.toLowerCase()}`;
        await lockClient.query(
          'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))',
          [lockKey],
        );

        actionPromise = action();
        actionPromise.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );

        let waiterFound = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && !settled) {
          const waitRes = await adminPool.query<{ pid: number }>(
            `SELECT w.pid
               FROM pg_catalog.pg_locks w
               JOIN pg_catalog.pg_locks h
                 ON h.database IS NOT DISTINCT FROM w.database
                AND h.locktype = 'advisory'
                AND h.classid = w.classid
                AND h.objid = w.objid
                AND h.objsubid = w.objsubid
                AND h.granted = true
              WHERE w.locktype = 'advisory'
                AND w.granted = false
                AND h.pid = $1
              LIMIT 1`,
            [holderPid],
          );
          if (waitRes.rows.length > 0) {
            waiterFound = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        expect(waiterFound).toBe(true);
        await assertWhileBlocked(lockClient);

        await lockClient.query('COMMIT');
        inTx = false;
        return await actionPromise;
      } catch (err) {
        if (inTx) {
          await lockClient.query('ROLLBACK').catch(() => {
            broken = true;
          });
          inTx = false;
        }
        if (actionPromise) {
          await actionPromise.catch(() => {});
        }
        throw err;
      } finally {
        if (inTx) {
          await lockClient.query('ROLLBACK').catch(() => {
            broken = true;
          });
        }
        lockClient.release(broken);
      }
    }

    // 1. Create an employee-scoped commission plan for Rep A
    const empPlan = await o.exec<HrCommissionPlanActionResult>(
      o.owner,
      'hr.commission.plan.upsert',
      {
        name: 'Chinh sach Rep A 3%',
        presetKind: 'flat_rate',
        flatRatePct: '3.000',
        employeeId: o.empAId,
      },
    );
    expect(empPlan.employeeId).toBe(o.empAId);

    // 2. Updating the employee-scoped plan acquires empA's advisory lock BEFORE locking commission_plan FOR UPDATE
    const updatedSameEmp = await runWithHeldEmployeeLock(
      o.empAId,
      () =>
        o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
          planId: empPlan.planId,
          name: 'Chinh sach Rep A 5%',
          presetKind: 'flat_rate',
          flatRatePct: '5.000',
          employeeId: o.empAId,
        }),
      async (lockClient) => {
        // Must succeed with NOWAIT because commissionPlanUpsert has NOT locked commission_plan yet
        const planLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, empPlan.planId],
        );
        expect(planLock.rows).toHaveLength(1);
      },
    );
    expect(updatedSameEmp.planId).toBe(empPlan.planId);
    expect(updatedSameEmp.employeeId).toBe(o.empAId);

    // 3. Re-scoping the plan from Rep A to Rep B locks old employee (empA) before commission_plan FOR UPDATE
    const switchedToEmpB = await runWithHeldEmployeeLock(
      o.empAId,
      () =>
        o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
          planId: empPlan.planId,
          name: 'Chinh sach Rep B 4%',
          presetKind: 'flat_rate',
          flatRatePct: '4.000',
          employeeId: o.empBId,
        }),
      async (lockClient) => {
        const planLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, empPlan.planId],
        );
        expect(planLock.rows).toHaveLength(1);
      },
    );
    expect(switchedToEmpB.planId).toBe(empPlan.planId);
    expect(switchedToEmpB.employeeId).toBe(o.empBId);

    // 4. Re-scoping from Rep B to org-wide (null employeeId) still locks old employee (empB) before FOR UPDATE
    const switchedToOrg = await runWithHeldEmployeeLock(
      o.empBId,
      () =>
        o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
          planId: empPlan.planId,
          name: 'Chinh sach toan cong ty 3.5%',
          presetKind: 'flat_rate',
          flatRatePct: '3.500',
          isDefault: true,
        }),
      async (lockClient) => {
        const planLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, empPlan.planId],
        );
        expect(planLock.rows).toHaveLength(1);
      },
    );
    expect(switchedToOrg.planId).toBe(empPlan.planId);
    expect(switchedToOrg.employeeId).toBeNull();
    expect(switchedToOrg.isDefault).toBe(true);

    // 4b. Re-scoping from org-wide (null) back to Rep B locks target employee (empB) before FOR UPDATE
    const switchedBackToEmpB = await runWithHeldEmployeeLock(
      o.empBId,
      () =>
        o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
          planId: empPlan.planId,
          name: 'Chinh sach Rep B 4.5%',
          presetKind: 'flat_rate',
          flatRatePct: '4.500',
          employeeId: o.empBId,
        }),
      async (lockClient) => {
        const planLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, empPlan.planId],
        );
        expect(planLock.rows).toHaveLength(1);
      },
    );
    expect(switchedBackToEmpB.planId).toBe(empPlan.planId);
    expect(switchedBackToEmpB.employeeId).toBe(o.empBId);
    expect(switchedBackToEmpB.isDefault).toBe(false);

    // 5. L1 department manager commissionStatementReject acquires employee advisory lock BEFORE
    //    verifyL1CurrentDepartmentForReject (payroll_employee FOR UPDATE) and BEFORE locking the statement line
    const draftLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-LOCK-10953-1',
        grossRevenueVnd: '20000000',
      },
    );
    expect(draftLine.status).toBe('draft');

    const rejectedByL1 = await runWithHeldEmployeeLock(
      o.empAId,
      () =>
        o.exec<HrCommissionStatementActionResult>(o.deptMgrA, 'hr.commission.statement.reject', {
          lineId: draftLine.lineId,
          decisionNote: 'Kiem tra khoa L1 #10953',
        }),
      async (lockClient) => {
        const empLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, o.empAId],
        );
        expect(empLock.rows).toHaveLength(1);
        const lineLock = await lockClient.query<{ id: string }>(
          `SELECT id FROM ludy_hr.commission_statement_line WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT`,
          [o.orgId, draftLine.lineId],
        );
        expect(lineLock.rows).toHaveLength(1);
      },
    );
    expect(rejectedByL1.lineId).toBe(draftLine.lineId);
    expect(rejectedByL1.status).toBe('rejected');

    // 6. L1 department re-check remains enforced after acquiring the advisory lock:
    //    if Rep A moves to Dept B, Dept A manager can no longer reject Rep A's draft line
    const draftLine2 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-LOCK-10953-2',
        grossRevenueVnd: '15000000',
      },
    );
    await o.exec(o.owner, 'hr.payroll.employee.edit', {
      employeeId: o.empAId,
      departmentId: o.deptBId,
    });
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.reject', {
        lineId: draftLine2.lineId,
        decisionNote: 'Nhan vien da chuyen phong ban',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMMISSION_DEPARTMENT_FORBIDDEN', status: 403 });
  });

  it('records commission cancellation actor and blocks relinking employee to canceller (#10976)', async () => {
    const o = await setupMultiUserOrg();

    async function withTenantCtx<T>(
      orgId: string,
      userId: string,
      fn: (client: pg.PoolClient) => Promise<T>,
    ): Promise<T> {
      const client = await adminPool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [
          JSON.stringify({
            v: 1,
            org: orgId,
            actor: 'user',
            user: userId,
            role: 'admin',
            le_scope: ['*'],
            flags: [],
          }),
        ]);
        await client.query('SET LOCAL ROLE ludy_tenant');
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
      pattern: RegExp,
    ): Promise<void> {
      await client.query('SAVEPOINT sp_10976');
      try {
        await expect(client.query(sqlText, [...params])).rejects.toMatchObject({
          message: expect.stringMatching(pattern),
        });
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT sp_10976');
        await client.query('RELEASE SAVEPOINT sp_10976');
      }
    }

    // Create an unlinked active employee in Dept A
    const unlinkedEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Chua Lien Ket 10976',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const unlinkedEmpId = unlinkedEmp.employeeId as string;

    // 1. Create a draft clawback on the unlinked employee and have unlinked admin cancel it
    const draftClawback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: unlinkedEmpId,
        lineKind: 'clawback',
        commissionAmountVnd: '-750000',
        note: 'Hoan tru nhap cho nhan vien chua lien ket',
      },
    );
    const cancelled = await o.exec<HrCommissionStatementActionResult>(
      o.admin,
      'hr.commission.statement.cancel',
      { lineId: draftClawback.lineId },
    );
    expect(cancelled.status).toBe('cancelled');

    const cancelledRow = await adminPool.query<{
      status: string;
      cancelled_by: string | null;
      reviewed_by: string | null;
      reviewed_at: Date | null;
    }>(
      `SELECT status, cancelled_by, reviewed_by, reviewed_at
         FROM ludy_hr.commission_statement_line
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, draftClawback.lineId],
    );
    expect(cancelledRow.rows[0]).toEqual({
      status: 'cancelled',
      cancelled_by: o.admin,
      reviewed_by: null,
      reviewed_at: null,
    });

    // 2. DB trigger & constraint enforcement on cancelled_by immutability and transitions
    const draftProbe = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-10976-PROBE',
        grossRevenueVnd: '20000000',
      },
    );
    await withTenantCtx(o.orgId, o.admin, async (client) => {
      // Cannot clear or alter cancelled_by once cancelled
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET cancelled_by = NULL
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftClawback.lineId],
        /HR_COMMISSION_TERMINAL_IMMUTABLE/,
      );
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET cancelled_by = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftClawback.lineId, o.owner],
        /HR_COMMISSION_TERMINAL_IMMUTABLE/,
      );
      // Cannot insert a draft row with non-null cancelled_by
      await expectSqlRejects(
        client,
        `INSERT INTO ludy_hr.commission_statement_line (
           org_id, legal_entity_id, period_month, employee_id, department_id,
           line_kind, source_kind, eligible_revenue_vnd, effective_rate_pct,
           commission_amount_vnd, status, cancelled_by, created_by
         ) VALUES (
           $1, $2, '2026-12', $3, $4,
           'commission', 'manual_batch', 10000000.00, 3.000,
           300000.00, 'draft', $5, $5
         )`,
        [o.orgId, o.legalEntityId, o.empAId, o.deptAId, o.admin],
        /row-level security|commission_statement_line_cancelled_by_ck/,
      );
      // Cannot set cancelled_by on a draft line
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET cancelled_by = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftProbe.lineId, o.admin],
        /HR_COMMISSION_DRAFT_REVIEW_COLUMNS_FORBIDDEN/,
      );
      // Expand/contract compatibility: omitting cancelled_by on draft -> cancelled auto-records v_user
      await client.query('SAVEPOINT sp_10976_autofill');
      try {
        const autoFilled = await client.query<{ cancelled_by: string | null }>(
          `UPDATE ludy_hr.commission_statement_line
              SET status = 'cancelled', cancelled_by = NULL
            WHERE org_id = $1 AND id = $2
            RETURNING cancelled_by`,
          [o.orgId, draftProbe.lineId],
        );
        expect(autoFilled.rows[0]?.cancelled_by).toBe(o.admin);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT sp_10976_autofill');
        await client.query('RELEASE SAVEPOINT sp_10976_autofill');
      }
      // Cannot transition draft -> cancelled with a forged different cancelled_by user
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET status = 'cancelled', cancelled_by = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftProbe.lineId, o.owner],
        /HR_COMMISSION_CANCEL_COLUMNS_INVALID/,
      );
      // Cannot set cancelled_by on draft -> approved or draft -> rejected
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET status = 'approved', reviewed_by = $3, reviewed_at = now(), cancelled_by = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftProbe.lineId, o.admin],
        /HR_COMMISSION_APPROVE_COLUMNS_INVALID/,
      );
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.commission_statement_line
            SET status = 'rejected', reviewed_by = $3, reviewed_at = now(), cancelled_by = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftProbe.lineId, o.admin],
        /HR_COMMISSION_REJECT_COLUMNS_INVALID/,
      );
    });

    // 3. Multi-approver org relink guard: unlinked admin who cancelled a line on unlinkedEmpId
    //    is blocked from linking themselves both via runtime command and direct SQL trigger
    await expect(
      o.exec(o.admin, 'hr.payroll.employee.link_member', {
        employeeId: unlinkedEmpId,
        userId: o.admin,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: unlinkedEmpId,
        userId: o.admin,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    await withTenantCtx(o.orgId, o.admin, async (client) => {
      await expectSqlRejects(
        client,
        `UPDATE ludy_hr.payroll_employee
            SET user_id = $3
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, unlinkedEmpId, o.admin],
        /HR_COMMISSION_DRAFT_BLOCKS_UNLINK/,
      );
    });

    // 4. Another eligible user who did NOT review or cancel unlinkedEmpId's lines CAN still be linked
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: unlinkedEmpId,
      userId: o.plainMember,
    });
    const linkedRow = await adminPool.query<{ user_id: string | null }>(
      `SELECT user_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, unlinkedEmpId],
    );
    expect(linkedRow.rows[0]?.user_id).toBe(o.plainMember);

    // 5. Sole-owner 1-person OPC (no other eligible approver) can still link themselves after cancelling
    const opc = await setupSoleOwnerOpc();
    await opc.exec(opc.owner, 'hr.payroll.employee.link_member', {
      employeeId: opc.empOwnerId,
      userId: null,
    });
    const opcDraft = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: opc.empOwnerId,
        lineKind: 'clawback',
        commissionAmountVnd: '-250000',
      },
    );
    await opc.exec(opc.owner, 'hr.commission.statement.cancel', { lineId: opcDraft.lineId });
    await opc.exec(opc.owner, 'hr.payroll.employee.link_member', {
      employeeId: opc.empOwnerId,
      userId: opc.owner,
    });
    const opcLinked = await adminPool.query<{ user_id: string | null }>(
      `SELECT user_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [opc.orgId, opc.empOwnerId],
    );
    expect(opcLinked.rows[0]?.user_id).toBe(opc.owner);

    // 6. Concurrent cancel + link_member serialization (both Runtime and direct SQL):
    //    Unlinked admin cannot race cancel + link_member under READ COMMITTED.
    const raceEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Kiem Tra Race 10976',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const raceEmpId = raceEmp.employeeId as string;
    const raceClawback = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: raceEmpId,
        lineKind: 'clawback',
        commissionAmountVnd: '-500000',
      },
    );

    // Direct SQL READ COMMITTED race: Tx1 cancels line (locks payroll_employee FOR SHARE);
    // Tx2 attempts to link admin to raceEmpId concurrently, blocks until Tx1 commits, then rejects.
    const tx1 = await adminPool.connect();
    const tx2 = await adminPool.connect();
    let tx1Broken = false;
    let tx2Broken = false;
    try {
      const adminCtx = JSON.stringify({
        v: 1,
        org: o.orgId,
        actor: 'user',
        user: o.admin,
        role: 'admin',
        le_scope: ['*'],
        flags: [],
      });
      await tx1.query('BEGIN');
      await tx1.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [adminCtx]);
      await tx1.query('SET LOCAL ROLE ludy_tenant');
      await tx1.query(
        `UPDATE ludy_hr.commission_statement_line
            SET status = 'cancelled', cancelled_by = $3, updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, raceClawback.lineId, o.admin],
      );

      await tx2.query('BEGIN');
      await tx2.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [adminCtx]);
      await tx2.query('SET LOCAL ROLE ludy_tenant');
      let tx2Settled = false;
      const tx2Promise = tx2
        .query(
          `UPDATE ludy_hr.payroll_employee
              SET user_id = $3, updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, raceEmpId, o.admin],
        )
        .then(
          () => {
            tx2Settled = true;
            return { ok: true as const };
          },
          (err: unknown) => {
            tx2Settled = true;
            return { ok: false as const, err };
          },
        );

      // Give PostgreSQL a moment to enter lock wait, confirming Tx2 blocks while Tx1 holds FOR SHARE
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tx2Settled).toBe(false);

      await tx1.query('COMMIT');
      const tx2Result = await tx2Promise;
      expect(tx2Result.ok).toBe(false);
      if (!tx2Result.ok) {
        expect(tx2Result.err).toMatchObject({
          message: expect.stringMatching(/HR_COMMISSION_DRAFT_BLOCKS_UNLINK/),
        });
      }
      await tx2.query('ROLLBACK');
    } catch (err) {
      await tx1.query('ROLLBACK').catch(() => {
        tx1Broken = true;
      });
      await tx2.query('ROLLBACK').catch(() => {
        tx2Broken = true;
      });
      throw err;
    } finally {
      tx1.release(tx1Broken);
      tx2.release(tx2Broken);
    }

    // Runtime concurrent race: Promise.allSettled on cancel + link_member never allows both to succeed
    const raceEmp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Kiem Tra Race Runtime 10976',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const raceEmp2Id = raceEmp2.employeeId as string;
    const raceClawback2 = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: raceEmp2Id,
        lineKind: 'clawback',
        commissionAmountVnd: '-400000',
      },
    );
    const [cancelOutcome, linkOutcome] = await Promise.allSettled([
      o.exec(o.admin, 'hr.commission.statement.cancel', { lineId: raceClawback2.lineId }),
      o.exec(o.admin, 'hr.payroll.employee.link_member', {
        employeeId: raceEmp2Id,
        userId: o.admin,
      }),
    ]);
    const fulfilledCount = [cancelOutcome, linkOutcome].filter((r) => r.status === 'fulfilled').length;
    expect(fulfilledCount).toBe(1);
    const finalState = await adminPool.query<{ user_id: string | null; status: string; cancelled_by: string | null }>(
      `SELECT e.user_id, l.status, l.cancelled_by
         FROM ludy_hr.payroll_employee e
         JOIN ludy_hr.commission_statement_line l
           ON l.org_id = e.org_id AND l.employee_id = e.id
        WHERE e.org_id = $1 AND e.id = $2 AND l.id = $3`,
      [o.orgId, raceEmp2Id, raceClawback2.lineId],
    );
    expect(
      finalState.rows[0]?.user_id === o.admin && finalState.rows[0]?.cancelled_by === o.admin,
    ).toBe(false);
  });

  it('paginates hr.self.commission.statement.list deterministically by keyset cursor with full summary and strict scope isolation (#11090)', async () => {
    const o = await setupMultiUserOrg();

    // Create 5 commission lines for Rep A in 2026-12 (3 approved, 1 draft, 1 rejected),
    // 1 line for Rep A in 2026-11, and 1 line for Rep B in 2026-12.
    const decLineIds: string[] = [];
    for (let idx = 1; idx <= 5; idx += 1) {
      const created = await o.exec<HrCommissionStatementActionResult>(
        o.owner,
        'hr.commission.statement.create_manual',
        {
          periodMonth: '2026-12',
          employeeId: o.empAId,
          sourceOrderNumber: `SO-PAG-12-${idx}`,
          grossRevenueVnd: String(idx * 10_000_000),
        },
      );
      decLineIds.push(created.lineId);
    }

    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: decLineIds[0]! });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: decLineIds[1]! });
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: decLineIds[2]! });
    await o.exec(o.admin, 'hr.commission.statement.reject', {
      lineId: decLineIds[4]!,
      decisionNote: 'Duplicate order entry',
    });

    const novLineA = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empAId,
        sourceOrderNumber: 'SO-PAG-11-1',
        grossRevenueVnd: '15000000',
      },
    );
    const decLineB = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-12',
        employeeId: o.empBId,
        sourceOrderNumber: 'SO-PAG-B-1',
        grossRevenueVnd: '20000000',
      },
    );

    const fullDec = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 20 },
    );
    expect(fullDec.items).toHaveLength(5);
    expect(fullDec.hasMore).toBe(false);
    expect(fullDec.nextCursor).toBeNull();

    // Walk all 5 lines in pages of 2; every page preserves the full-period summary
    const p1 = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 2 },
    );
    expect(p1.items).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe(p1.items[1]!.id);
    expect(p1.summary).toEqual(fullDec.summary);

    const p2 = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 2, cursor: p1.nextCursor! },
    );
    expect(p2.items).toHaveLength(2);
    expect(p2.hasMore).toBe(true);
    expect(p2.nextCursor).toBe(p2.items[1]!.id);
    expect(p2.summary).toEqual(fullDec.summary);

    const p3 = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 2, cursor: p2.nextCursor! },
    );
    expect(p3.items).toHaveLength(1);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeNull();
    expect(p3.summary).toEqual(fullDec.summary);

    const pagedIds = [...p1.items, ...p2.items, ...p3.items].map((item) => item.id);
    expect(pagedIds).toEqual(fullDec.items.map((item) => item.id));
    expect(new Set(pagedIds).size).toBe(5);

    // Status filter + cursor pagination returns only approved lines across pages
    const approvedP1 = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', status: 'approved', limit: 2 },
    );
    expect(approvedP1.items).toHaveLength(2);
    expect(approvedP1.items.every((item) => item.status === 'approved')).toBe(true);
    expect(approvedP1.hasMore).toBe(true);
    expect(approvedP1.nextCursor).toBe(approvedP1.items[1]!.id);

    const approvedP2 = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', status: 'approved', limit: 2, cursor: approvedP1.nextCursor! },
    );
    expect(approvedP2.items).toHaveLength(1);
    expect(approvedP2.items[0]!.status).toBe('approved');
    expect(approvedP2.hasMore).toBe(false);
    expect(approvedP2.nextCursor).toBeNull();
    expect(
      new Set([...approvedP1.items, ...approvedP2.items].map((item) => item.id)).size,
    ).toBe(3);

    // Foreign employee cursor and cross-period cursor fail closed to an empty page without leaking data
    const foreignCursorPage = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 10, cursor: decLineB.lineId },
    );
    expect(foreignCursorPage.items).toEqual([]);
    expect(foreignCursorPage.hasMore).toBe(false);
    expect(foreignCursorPage.nextCursor).toBeNull();

    const crossPeriodCursorPage = await o.query<HrSelfCommissionStatementListResult>(
      o.repA,
      'hr.self.commission.statement.list',
      { periodMonth: '2026-12', limit: 10, cursor: novLineA.lineId },
    );
    expect(crossPeriodCursorPage.items).toEqual([]);
    expect(crossPeriodCursorPage.hasMore).toBe(false);
    expect(crossPeriodCursorPage.nextCursor).toBeNull();
  });
});
