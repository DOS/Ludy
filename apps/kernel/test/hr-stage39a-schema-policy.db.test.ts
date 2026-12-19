// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A S39A-1 DB integration tests (#10359, docs/plan/payroll.md section 38) on real PostgreSQL 17:
// 1. Recurring allowance calc_basis ('flat_monthly' default vs 'per_worked_day' + prorate_cap_days),
//    CHECK constraints, draft payroll sync (no double-proration + 1,200,000 VND lunch PIT cap split),
//    automatic per_worked_day re-evaluation on unpaidLeaveDays change, and self-service read-only view.
// 2. Attendance bonus ("Chuyen can") policy CRUD, partial active scope uniqueness (NULLS NOT DISTINCT),
//    archived branch/department rejection, zero raw VND in audit_event, and scoped role/tenant RLS
//    (linked active member sees only org-wide + own branch/dept active policies, never another branch/dept).
// 3. Multi-branch payroll cost allocation (`ludy_hr.payroll_branch_allocation`) strict owner/admin-only RLS
//    (branch managers, linked active employees, members, viewers, and other orgs denied), draft/freeze write guard,
//    and DELETE denial.
// 4. `ludy_kernel.org_purge` cleanup of both new tables.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrPayrollInputs,
  type HrAttendanceBonusPolicyActionResult,
  type HrAttendanceBonusPolicyView,
  type HrDepartmentWritten,
  type HrRecurringAllowanceActionResult,
  type HrRecurringAllowanceView,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfCompensationResult,
  type HrWorkLocationView,
  type HrWritten,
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
import { setRuleStatus, type PayrollBreakdown } from '@ludy/l10n-vn';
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

suite('HR Stage 39A S39A-1 attendance pay schema, policies, branch allocation RLS & org_purge (#10359)', () => {
  const dbName = `ludy_test_hr39a1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function expectSqlError(
    client: pg.PoolClient,
    queryText: string,
    values: unknown[],
    matcher: RegExp | Record<string, unknown>,
  ): Promise<void> {
    await client.query('SAVEPOINT expect_err');
    try {
      await expect(client.query(queryText, values)).rejects.toMatchObject(
        matcher instanceof RegExp ? { message: expect.stringMatching(matcher) } : matcher,
      );
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT expect_err');
      await client.query('RELEASE SAVEPOINT expect_err');
    }
  }

  async function withTenantUser<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'viewer',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', $3::text,
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [orgId, userId, role],
      );
      await client.query('SET LOCAL ROLE ludy_tenant');
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr39a1', subject: `${role}-${tag}`, email: `${role}-${tag}@hr39a1.test`, name });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const branchMgr = await person('brmgr', 'Quan Ly Chi Nhanh');
    const staffLinked = await person('staff', 'Nguyen Van An');
    const plainMember = await person('plain', 'Thanh Vien Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39A-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, branchMgr, staffLinked, plainMember, viewer],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, branchMgr, staffLinked, plainMember, viewer, exec, query };
  }

  beforeAll(async () => {
    setRuleStatus('commentary');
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
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('covers per_worked_day recurring allowances, attendance bonus policy CRUD/scoped RLS, strict owner/admin branch allocation RLS/freeze guards, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    // 1. Setup branches, departments, and linked employee
    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Q1',
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Q7',
    });
    await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
      locationId: locQ1.id,
      managerUserId: o.branchMgr,
    });
    const locArchived = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-OLD',
      name: 'Chi nhanh Cu',
    });
    await o.exec(o.owner, 'hr.workLocation.archive', { locationId: locArchived.id });

    const deptSales = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kinh doanh',
      payFunction: 'sales',
    });
    const deptOps = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Van hanh',
      payFunction: 'production',
    });

    const empRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van An',
      homeLocationId: locQ1.id,
      departmentId: deptSales.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const empId = empRes.employeeId as string;
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empId,
      userId: o.staffLinked,
    });

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [o.orgId],
      )
    ).rows[0]!.id;

    // 2. Recurring allowance: flat_monthly default (backward compatibility) + per_worked_day + prorateCapDays
    const flatPhone = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empId,
      code: 'phone',
      label: 'Phu cap dien thoai',
      amount: '500000',
      namedInContract: true,
    });
    const dailyLunch = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empId,
      code: 'lunch',
      label: 'Tien an trua theo ngay cong',
      amount: '60000',
      calcBasis: 'per_worked_day',
      prorateCapDays: '22',
      namedInContract: true,
    });

    // Switching calcBasis without a new amount is refused so a monthly sum cannot be read as a daily rate (22-26x overpayment)
    await expect(
      o.exec(o.owner, 'hr.payroll.allowance.update', {
        allowanceId: flatPhone.allowanceId,
        calcBasis: 'per_worked_day',
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_PRORATE_CAP_INVALID', status: 422 });

    // Updating calcBasis back to flat_monthly with a non-null prorateCapDays fails validation
    await expect(
      o.exec(o.owner, 'hr.payroll.allowance.update', {
        allowanceId: dailyLunch.allowanceId,
        calcBasis: 'flat_monthly',
        amount: '1200000',
        prorateCapDays: '22',
      }),
    ).rejects.toThrow();

    // DB CHECK constraint also rejects flat_monthly + non-null prorate_cap_days directly
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.recurring_allowance SET prorate_cap_days = 20 WHERE org_id = $1 AND id = $2`,
        [o.orgId, flatPhone.allowanceId],
      ),
    ).rejects.toThrow(/recurring_allowance_calc_basis_cap_ck/);

    const listedAllowances = await o.query<HrRecurringAllowanceView[]>(o.owner, 'hr.payroll.allowance.list', {
      employeeId: empId,
    });
    const lunchRow = listedAllowances.find((a) => a.id === dailyLunch.allowanceId);
    const phoneRow = listedAllowances.find((a) => a.id === flatPhone.allowanceId);
    expect(phoneRow).toMatchObject({ calcBasis: 'flat_monthly', prorateCapDays: null });
    expect(lunchRow).toMatchObject({ calcBasis: 'per_worked_day', prorateCapDays: '22' });

    // Self-service compensation exposes calcBasis and prorateCapDays to linked employee
    const selfComp = await o.query<HrSelfCompensationResult>(o.staffLinked, 'hr.self.compensation.list', {});
    expect(selfComp.linked).toBe(true);
    expect(selfComp.allowances.find((a) => a.id === dailyLunch.allowanceId)).toMatchObject({
      calcBasis: 'per_worked_day',
      prorateCapDays: '22',
    });

    // Open draft payroll run for 2026-10 (26 working days) and verify per_worked_day lunch:
    // 60,000 * min(26, 22) = 1,320,000 -> exempt 1,200,000 + taxable 120,000 (not double-prorated!)
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-10',
      workingDays: '26',
    });
    const sheetFull = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    const lineFull = sheetFull.lines.find((l) => l.employeeId === empId);
    expect(lineFull).toBeTruthy();
    const parsedFull = zHrPayrollInputs.parse(lineFull!.inputs);
    const lunchInputFull = parsedFull.allowances.find((a) => a.code === 'lunch');
    expect(lunchInputFull).toMatchObject({
      amount: '1320000',
      exemptAmount: '1200000',
      calcBasis: 'per_worked_day',
      prorateWithBase: false,
    });

    // Set unpaidLeaveDays = '6' (20 worked days out of 26) via hr.payroll.line.inputs.set:
    // - monthly base & flat phone allowance ARE prorated (500,000 * 20/26 = 384,615)
    // - per_worked_day lunch is automatically re-evaluated as 60,000 * 20 = 1,200,000 (100% PIT-exempt, NOT double-prorated!)
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineFull!.id,
      inputs: {
        ...parsedFull,
        unpaidLeaveDays: '6',
      },
    });
    const sheet20 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    const line20 = sheet20.lines.find((l) => l.employeeId === empId);
    expect(line20).toBeTruthy();
    const parsed20 = zHrPayrollInputs.parse(line20!.inputs);
    expect(parsed20.allowances.find((a) => a.code === 'lunch')).toMatchObject({
      amount: '1200000',
      exemptAmount: '1200000',
      calcBasis: 'per_worked_day',
      prorateWithBase: false,
    });
    const breakdown20 = line20!.breakdown as unknown as PayrollBreakdown;
    const phonePaid = breakdown20.pay.allowances.find((a) => a.label === 'Phu cap dien thoai')?.paid;
    const lunchPaid = breakdown20.pay.allowances.find((a) => a.label === 'Tien an trua theo ngay cong')?.paid;
    expect(phonePaid).toBe('384615');
    expect(lunchPaid).toBe('1200000');

    // 3. Attendance bonus policy CRUD, uniqueness, archived scope validation, audit privacy, and scoped RLS
    const orgWidePolicy = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Thuong chuyen can toan cong ty',
        bonusAmount: '500000',
        maxLateCount: 1,
        maxEarlyLeaveCount: 0,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '22',
        allowMissingCheckout: false,
        effectiveFrom: '2026-10-01',
      },
    );
    expect(orgWidePolicy.active).toBe(true);

    // Duplicate active NULL-scoped policy fails with 409 HR_ATTENDANCE_BONUS_POLICY_CONFLICT (NULLS NOT DISTINCT)
    await expect(
      o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.create', {
        name: 'Trung pham vi toan cong ty',
        bonusAmount: '600000',
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_BONUS_POLICY_CONFLICT', status: 409 });

    // Branch + department specific policies: Q1/Sales (matches staffLinked), Q7 (other branch), Ops (other dept)
    const branchQ1SalesPolicy = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.admin,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Thuong chuyen can Q1 Sales',
        bonusAmount: '750000',
        workLocationId: locQ1.id,
        departmentId: deptSales.departmentId,
        maxLateCount: 0,
        maxEarlyLeaveCount: 0,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '24',
      },
    );
    const branchQ7Policy = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.admin,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Thuong chuyen can Q7',
        bonusAmount: '820000',
        workLocationId: locQ7.id,
      },
    );
    const deptOpsPolicy = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.admin,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Thuong chuyen can Van hanh',
        bonusAmount: '880000',
        departmentId: deptOps.departmentId,
      },
    );

    // Archived work_location is rejected with 422
    await expect(
      o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.create', {
        name: 'Chi nhanh da luu tru',
        bonusAmount: '400000',
        workLocationId: locArchived.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_BONUS_POLICY_LOCATION_INVALID', status: 422 });

    // Update policy
    const updated = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.update',
      {
        policyId: orgWidePolicy.policyId,
        bonusAmount: '550000',
        maxLateCount: 2,
      },
    );
    expect(updated.active).toBe(true);

    // Archive org-wide policy -> allows creating a new active org-wide policy for the same scope
    await o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.archive', {
      policyId: orgWidePolicy.policyId,
    });
    const replacementPolicy = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Thuong chuyen can Q4 2026',
        bonusAmount: '650000',
        maxLateCount: 1,
      },
    );
    expect(replacementPolicy.active).toBe(true);

    const activeOrgWide = await o.query<HrAttendanceBonusPolicyView[]>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.list',
      { activeOnly: true, workLocationId: null, departmentId: null },
    );
    expect(activeOrgWide.map((p) => p.id)).toEqual([replacementPolicy.policyId]);

    // Member / viewer cannot call manager-only attendance bonus policy list or create
    await expect(o.query(o.staffLinked, 'hr.payroll.attendance_bonus_policy.list', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      o.exec(o.branchMgr, 'hr.payroll.attendance_bonus_policy.create', {
        name: 'Khong duoc phep',
        bonusAmount: '100000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Zero raw VND amounts leak into audit_event
    const auditRows = (
      await adminPool.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command LIKE 'hr.payroll.attendance_bonus_policy.%'`,
        [o.orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(6);
    for (const r of auditRows) {
      const serialized = JSON.stringify(r.detail);
      for (const secret of ['500000', '550000', '650000', '750000', '820000', '880000']) {
        expect(serialized).not.toContain(secret);
      }
    }

    // Direct SQL RLS on attendance_bonus_policy:
    // - Active linked employee (in Q1 + Sales) sees org-wide + Q1/Sales active policies ONLY;
    //   archived orgWidePolicy, other branch (Q7), and other dept (Ops) are ALL hidden; DELETE refused (42501).
    await withTenantUser(o.orgId, o.staffLinked, 'member', async (client) => {
      const visible = (
        await client.query<{ id: string }>(`SELECT id FROM ludy_hr.attendance_bonus_policy ORDER BY id`)
      ).rows.map((r) => r.id);
      expect(visible.sort()).toEqual([branchQ1SalesPolicy.policyId, replacementPolicy.policyId].sort());
      expect(visible).not.toContain(orgWidePolicy.policyId);
      expect(visible).not.toContain(branchQ7Policy.policyId);
      expect(visible).not.toContain(deptOpsPolicy.policyId);
      await expectSqlError(
        client,
        `DELETE FROM ludy_hr.attendance_bonus_policy WHERE id = $1`,
        [branchQ1SalesPolicy.policyId],
        { code: '42501' },
      );
    });
    // - Unlinked plain member, viewer, and Org 2 owner see 0 rows
    for (const [orgIdCheck, userIdCheck, roleCheck] of [
      [o.orgId, o.plainMember, 'member'],
      [o.orgId, o.viewer, 'viewer'],
      [o2.orgId, o2.owner, 'owner'],
    ] as const) {
      await withTenantUser(orgIdCheck, userIdCheck, roleCheck, async (client) => {
        const res = await client.query(`SELECT id FROM ludy_hr.attendance_bonus_policy WHERE org_id = $1`, [o.orgId]);
        expect(res.rows).toEqual([]);
      });
    }

    // 4. payroll_branch_allocation: strict owner/admin-only RLS + draft/freeze write guards + DELETE denied
    const allocId = randomUUID();
    await withTenantUser(o.orgId, o.owner, 'owner', async (client) => {
      await client.query(
        `INSERT INTO ludy_hr.payroll_branch_allocation (
           org_id, id, run_id, month, work_location_id, employee_count,
           gross_vnd, employer_bhxh_vnd, employer_bhyt_vnd, employer_bhtn_vnd, employer_union_vnd,
           overtime_vnd, attendance_bonus_vnd, per_day_allowance_vnd, net_vnd, employer_cost_vnd,
           floater_hours_lent, floater_hours_borrowed, floater_cost_lent_vnd, floater_cost_borrowed_vnd,
           allocation_method
         ) VALUES (
           $1, $2, $3, '2026-10', $4, 1,
           15000000, 2625000, 450000, 150000, 300000,
           0, 500000, 1200000, 14000000, 18525000,
           0, 0, 0, 0,
           'home_location'
         )`,
        [o.orgId, allocId, run.runId, locQ1.id],
      );
      // Verify month mismatch guard rejects wrong month
      await expectSqlError(
        client,
        `INSERT INTO ludy_hr.payroll_branch_allocation (
           org_id, id, run_id, month, work_location_id, employee_count, allocation_method
         ) VALUES ($1, $2, $3, '2026-11', NULL, 1, 'home_location')`,
        [o.orgId, randomUUID(), run.runId],
        /HR_BRANCH_ALLOCATION_MONTH_MISMATCH/,
      );

      // Freeze allocation and verify subsequent UPDATE fails with HR_BRANCH_ALLOCATION_FROZEN
      await client.query(
        `UPDATE ludy_hr.payroll_branch_allocation SET frozen_at = now() WHERE org_id = $1 AND id = $2`,
        [o.orgId, allocId],
      );
      await expectSqlError(
        client,
        `UPDATE ludy_hr.payroll_branch_allocation SET gross_vnd = 16000000 WHERE org_id = $1 AND id = $2`,
        [o.orgId, allocId],
        /HR_BRANCH_ALLOCATION_FROZEN/,
      );

      // DELETE is refused even for owner
      await expectSqlError(
        client,
        `DELETE FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1 AND id = $2`,
        [o.orgId, allocId],
        { code: '42501' },
      );
    });

    // Persist one real allocation row via adminPool so it survives for SELECT isolation and org_purge checks
    const persistedAllocId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_branch_allocation (
         org_id, id, legal_entity_id, run_id, month, work_location_id, employee_count,
         gross_vnd, employer_bhxh_vnd, employer_bhyt_vnd, employer_bhtn_vnd, employer_union_vnd,
         overtime_vnd, attendance_bonus_vnd, per_day_allowance_vnd, net_vnd, employer_cost_vnd,
         floater_hours_lent, floater_hours_borrowed, floater_cost_lent_vnd, floater_cost_borrowed_vnd,
         allocation_method
       ) VALUES (
         $1, $2, $3, $4, '2026-10', $5, 1,
         15000000, 2625000, 450000, 150000, 300000,
         0, 500000, 1200000, 14000000, 18525000,
         0, 0, 0, 0,
         'home_location'
       )`,
      [o.orgId, persistedAllocId, defaultLeId, run.runId, locQ1.id],
    );

    // Owner and admin CAN see persisted allocation row
    for (const [uid, role] of [
      [o.owner, 'owner'],
      [o.admin, 'admin'],
    ] as const) {
      await withTenantUser(o.orgId, uid, role, async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1`,
          [o.orgId],
        );
        expect(res.rows.map((r) => r.id)).toEqual([persistedAllocId]);
      });
    }

    // Branch manager, active linked employee, plain member, viewer, and Org 2 owner ALL see 0 rows and fail INSERT with 42501
    for (const [orgIdCheck, userIdCheck, roleCheck] of [
      [o.orgId, o.branchMgr, 'member'],
      [o.orgId, o.staffLinked, 'member'],
      [o.orgId, o.plainMember, 'member'],
      [o.orgId, o.viewer, 'viewer'],
      [o2.orgId, o2.owner, 'owner'],
    ] as const) {
      await withTenantUser(orgIdCheck, userIdCheck, roleCheck, async (client) => {
        const res = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1`, [o.orgId]);
        expect(res.rows).toEqual([]);
        await expectSqlError(
          client,
          `INSERT INTO ludy_hr.payroll_branch_allocation (
             org_id, id, legal_entity_id, run_id, month, employee_count, allocation_method
           ) VALUES ($1, $2, $3, $4, '2026-10', 1, 'home_location')`,
          [o.orgId, randomUUID(), defaultLeId, run.runId],
          { code: '42501' },
        );
      });
    }

    // 5. org_purge cleanly removes both attendance_bonus_policy and payroll_branch_allocation
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 39A-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.attendance_bonus_policy', 'ludy_hr.payroll_branch_allocation']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
