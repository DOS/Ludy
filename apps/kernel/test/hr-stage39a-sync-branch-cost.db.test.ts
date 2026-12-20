// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A S39A-2 DB integration tests (#10360, docs/plan/payroll.md section 38) on real PostgreSQL 17:
// 1. Attendance-driven payroll preview (`hr.payroll.attendance_pay.preview`):
//    - Attendance bonus policy specificity precedence: branch+department > branch > department > org-wide default
//    - Per-worked-day lunch allowance calculation with 1,200,000 VND/month PIT-exempt vs taxable split
//    - Near-miss & meal PIT cap deterministic checks (llmCost: 0) and diff vs draft run lines.
// 2. Draft payroll sync (`hr.payroll.run.sync_attendance_pay`):
//    - Syncs computed attendanceBonus & per_worked_day allowances into draft payroll_line
//    - Preserves manual overrides unless explicitly reset via `resetManualOverridesForLineId`
//    - Refuses invalid `resetManualOverridesForLineId` with 404 `HR_LINE_NOT_FOUND`
//    - Refuses approved/non-draft runs with 409 `HR_RUN_NOT_DRAFT`
//    - Zero raw VND amounts in `audit_event`.
// 3. S39A-1 P2 follow-ups in `payroll-run.ts`:
//    - `runImportTimekeeping` refreshes `per_worked_day` catalog allowances when `unpaidLeaveDays` changes
//    - `runSyncLeave` batches `per_worked_day` catalog refresh across multiple changed employees.
// 4. Employee self-service (`hr.self.attendance_pay.get`):
//    - Linked member reads own MTD Chuyen can status, active policy thresholds, remaining margins,
//      approved `unpaid_leave` requests, and per-worked-day meal PIT cap progress with zero peer or branch payroll exposure
//    - Unlinked member is rejected with 403 `HR_SELF_NOT_LINKED`.
// 5. Actual multi-branch payroll cost (`hr.payroll.branch_cost.get`, `hr.payroll.branch_cost.export_xlsx`,
//    and atomic freeze on `hr.payroll.run.approve`):
//    - 0 branches configured -> `hasBranches: false`, `branches: []`
//    - Multi-branch hours-weighted allocation + cross-branch floater transfer ledger ->
//      0 rounding drift against run totals, SUM(floaterCostLentVnd) === SUM(floaterCostBorrowedVnd)
//    - MoM spike comparison against prior approved frozen snapshot
//    - Strictly rejects branch managers, L1 department managers, members, and viewers with 403
//    - `runApprove` materializes & freezes `payroll_branch_allocation`, blocking post-approval edits
//    - Formula-safe 3-sheet ExcelJS export with zero raw VND in `audit_event`.
// 6. `VyTasksRail` watches (`hr.action_feed`):
//    - Emits `chuyen-can-near-miss` and `branch-cost-spike` (`llmCost: 0`) for owner/admin with zero VND/PII
//    - Branch manager / L1 manager NEVER receives `chuyen-can-near-miss` or `branch-cost-spike`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrPayrollInputs,
  type HrActionFeedResult,
  type HrAttendanceBonusPolicyActionResult,
  type HrAttendancePayPreviewResult,
  type HrBranchPayrollCostExportResult,
  type HrBranchPayrollCostResult,
  type HrDepartmentWritten,
  type HrRecurringAllowanceActionResult,
  type HrRunSheet,
  type HrRunSyncAttendancePayResult,
  type HrRunWritten,
  type HrSelfAttendancePayResult,
  type HrShiftTemplateView,
  type HrWorkLocationView,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money, toMoney } from '@ludy/l10n-vn';
import {
  hrCommands,
  hrQueries,
  inspectBranchPayrollCostWorkbook,
} from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })),
    PAYROLL_POSTING_MAPS: Object.fromEntries(
      Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [regime, { ...map }]),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const setPayrollConfirmed = (confirmed: boolean) => {
  const status = confirmed ? 'confirmed' : 'commentary';
  for (const row of PAYROLL_RULES) (row as { status: string }).status = status;
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    (map.adjustments as { status: string }).status = status;
  }
};

suite('HR Stage 39A S39A-2 attendance pay preview/sync, self progress, multi-branch cost & watches (#10360)', () => {
  const dbName = `ludy_test_hr39a2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function seedWorkedDays(params: {
    orgId: string;
    legalEntityId: string;
    employeeId: string;
    month: string;
    days: Array<{
      day: number;
      workLocationId: string | null;
      workedMinutes?: number;
      lateMinutes?: number;
      missingCheckout?: boolean;
    }>;
  }): Promise<void> {
    for (const d of params.days) {
      const dd = String(d.day).padStart(2, '0');
      const workDate = `${params.month}-${dd}`;
      const startHour = 8;
      const startMin = d.lateMinutes ?? 0;
      const checkInIso = `${workDate}T${String(startHour + Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}:00+07:00`;
      const workedMins = d.workedMinutes ?? 480;
      // Match shift template HC (08:00-17:00, 60m break = 480 net worked minutes) so on-time shifts have 0 early leaves.
      const checkOutIso = d.missingCheckout ? null : `${workDate}T17:00:00+07:00`;
      await adminPool.query(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_date,
           checked_in_at, checked_out_at, check_in_method,
           worked_minutes, status, work_location_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::timestamptz, $6::timestamptz, 'web', $7::int, $8::text, $9::uuid)`,
        [
          params.orgId,
          params.legalEntityId,
          params.employeeId,
          workDate,
          checkInIso,
          checkOutIso,
          d.missingCheckout ? null : workedMins,
          d.missingCheckout ? 'missing_checkout' : 'present',
          d.workLocationId,
        ],
      );
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39a2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39a2.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const branchMgr = await person('brmgr', 'Quan Ly Chi Nhanh');
    const deptMgr = await person('deptmgr', 'Truong Phong');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const unlinkedMember = await person('unlinked', 'Thanh Vien Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39A-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES
         ($1, $2, 'admin'),
         ($1, $3, 'member'),
         ($1, $4, 'member'),
         ($1, $5, 'member'),
         ($1, $6, 'member'),
         ($1, $7, 'member'),
         ($1, $8, 'viewer')`,
      [orgId, admin, branchMgr, deptMgr, staffA, staffB, unlinkedMember, viewer],
    );

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      defaultLeId,
      owner,
      admin,
      branchMgr,
      deptMgr,
      staffA,
      staffB,
      unlinkedMember,
      viewer,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    setPayrollConfirmed(true);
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
    setPayrollConfirmed(false);
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('handles 0-branch orgs cleanly (hasBranches=false) and rejects non-owner/admin callers on branchCost endpoints', async () => {
    const o = await setupOrg();

    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Mot Chi Nhanh',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-07',
      workingDays: '22',
    });

    const cost = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
      month: '2026-07',
    });
    expect(cost.hasBranches).toBe(false);
    expect(cost.branches).toEqual([]);
    expect(cost.runId).toBe(run.runId);
    expect(cost.totals.reconciliationDriftVnd).toBe('0');

    // Member & viewer must be rejected with 403
    await expect(
      o.query(o.staffA, 'hr.payroll.branch_cost.get', { month: '2026-07' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.payroll.branch_cost.get', { month: '2026-07' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.payroll.branch_cost.export_xlsx', { month: '2026-07', lang: 'vi' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('runs end-to-end attendance pay preview, policy precedence, draft sync with manual override preservation, P2 timekeeping/leave refreshes, self-service progress, multi-branch cost + floater allocation, approval freeze, formula-safe XLSX, and owner-only Vy watches', async () => {
    const o = await setupOrg();

    // 1. Create two branches (one with formula-injection payload in name to verify export neutralization)
    // and two departments, assign branchMgr to Q1 and deptMgr to Sales.
    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: '=Chi nhanh Quan 1',
      address: '123 Le Loi',
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh',
    });
    await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
      locationId: locQ1.id,
      managerUserId: o.branchMgr,
    });

    const deptSales = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kinh doanh',
      payFunction: 'sales',
    });
    await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.set_manager', {
      departmentId: deptSales.departmentId,
      managerUserId: o.deptMgr,
    });
    const deptOps = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Van hanh',
      payFunction: 'production',
    });

    // 2. Create 3 active employees:
    // - empA: Q1 + Sales (matches branch_department policy) -> linked to staffA
    // - empB: Q1 + Ops (matches branch policy) -> linked to staffB
    // - empC: Q7 + Sales (matches department policy)
    const empARes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van An',
      homeLocationId: locQ1.id,
      departmentId: deptSales.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '18000000',
      },
    });
    const empA = empARes.employeeId as string;
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empA,
      userId: o.staffA,
    });

    const empBRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Binh',
      homeLocationId: locQ1.id,
      departmentId: deptOps.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const empB = empBRes.employeeId as string;
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empB,
      userId: o.staffB,
    });

    const empCRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Le Minh Cuong',
      homeLocationId: locQ7.id,
      departmentId: deptSales.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      },
    });
    const empC = empCRes.employeeId as string;

    // 4th employee with ZERO attendance logs in 2026-08 to verify sync_attendance_pay never zeroes
    // per_worked_day allowances or awards a phantom attendance bonus when an employee does not clock in.
    const empNoLogsRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Pham Khong Cham Cong',
      homeLocationId: locQ1.id,
      departmentId: deptOps.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '13000000',
      },
    });
    const empNoLogs = empNoLogsRes.employeeId as string;

    // 3. Create 4 attendance bonus policies to verify specificity precedence:
    //    branch+dept (1,000,000, maxLate=1) > branch Q1 (800,000, maxLate=2) > dept Sales (600,000, maxLate=1) > org default (500,000)
    const polOrg = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Chuyen can toan cong ty',
        bonusAmount: '500000',
        maxLateCount: 2,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '10',
        allowMissingCheckout: false,
        effectiveFrom: '2026-01-01',
      },
    );
    const polDept = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Chuyen can phong Kinh doanh',
        bonusAmount: '600000',
        maxLateCount: 1,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '10',
        allowMissingCheckout: false,
        departmentId: deptSales.departmentId,
        effectiveFrom: '2026-01-01',
      },
    );
    const polBranch = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Chuyen can chi nhanh Q1',
        bonusAmount: '800000',
        maxLateCount: 2,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '10',
        allowMissingCheckout: false,
        workLocationId: locQ1.id,
        effectiveFrom: '2026-01-01',
      },
    );
    const polBoth = await o.exec<HrAttendanceBonusPolicyActionResult>(
      o.owner,
      'hr.payroll.attendance_bonus_policy.create',
      {
        name: 'Chuyen can Q1 Kinh doanh',
        bonusAmount: '1000000',
        maxLateCount: 1,
        maxEarlyLeaveCount: 0,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '10',
        allowMissingCheckout: false,
        workLocationId: locQ1.id,
        departmentId: deptSales.departmentId,
        effectiveFrom: '2026-01-01',
      },
    );

    // 4. Create per_worked_day lunch allowances (70,000 VND/day for empA, 50,000 VND/day for empB):
    //    On 20 worked days = 1,400,000 VND -> 1,200,000 PIT-exempt + 200,000 taxable!
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empA,
      code: 'lunch',
      label: 'Phu cap an trua theo ngay cong',
      amount: '70000',
      calcBasis: 'per_worked_day',
      namedInContract: true,
      effectiveFrom: '2026-01-01',
    });
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empB,
      code: 'lunch',
      label: 'Phu cap an trua theo ngay cong',
      amount: '50000',
      calcBasis: 'per_worked_day',
      namedInContract: true,
      effectiveFrom: '2026-01-01',
    });
    await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empNoLogs,
      code: 'lunch',
      label: 'Phu cap an trua theo ngay cong',
      amount: '50000',
      calcBasis: 'per_worked_day',
      namedInContract: true,
      effectiveFrom: '2026-01-01',
    });

    // 5. Create a shift template (08:00-17:00, 60m break = 8h, grace 5m) and published assignments
    //    so late check-ins are detected for empA and empC!
    const shiftTpl = await o.exec<HrShiftTemplateView>(o.owner, 'hr.shift.template.create', {
      code: 'HC',
      name: 'Ca hanh chinh',
      startMinute: 480,
      endMinute: 1020,
      breakMinutes: 60,
      graceLateMinutes: 5,
      graceEarlyMinutes: 5,
    });
    // Exact non-Sunday, non-holiday normal workdays for 2026-07, 2026-08, and 2026-10
    const JUL_WORK_DAYS = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 13, 14] as const;
    const AUG_WORK_DAYS = [1, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22, 24] as const;
    const OCT_WORK_DAYS = [1, 2, 3, 5, 6, 7, 8, 9, 10, 12, 13, 14] as const;

    for (let idx = 0; idx < AUG_WORK_DAYS.length; idx += 1) {
      const dd = String(AUG_WORK_DAYS[idx]!).padStart(2, '0');
      await adminPool.query(
        `INSERT INTO ludy_hr.shift_assignment (
           org_id, legal_entity_id, employee_id, shift_template_id, work_date, work_location_id, publish_status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6::uuid, 'published')`,
        [
          o.orgId,
          o.defaultLeId,
          empA,
          shiftTpl.id,
          `2026-08-${dd}`,
          idx < 15 ? locQ1.id : locQ7.id, // empA floats to Q7 for 5 days (40h)!
        ],
      );
    }
    for (let idx = 0; idx < 12; idx += 1) {
      const dd = String(AUG_WORK_DAYS[idx]!).padStart(2, '0');
      await adminPool.query(
        `INSERT INTO ludy_hr.shift_assignment (
           org_id, legal_entity_id, employee_id, shift_template_id, work_date, work_location_id, publish_status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6::uuid, 'published')`,
        [o.orgId, o.defaultLeId, empC, shiftTpl.id, `2026-08-${dd}`, locQ7.id],
      );
    }

    // 6. Seed 2026-07 (prior month) baseline payroll run, approve & freeze it so 2026-08 gets MoM comparison
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empA,
      month: '2026-07',
      days: JUL_WORK_DAYS.map((day) => ({
        day,
        workLocationId: locQ1.id,
      })),
    });
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empB,
      month: '2026-07',
      days: JUL_WORK_DAYS.map((day) => ({
        day,
        workLocationId: locQ1.id,
      })),
    });
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empC,
      month: '2026-07',
      days: JUL_WORK_DAYS.map((day) => ({
        day,
        workLocationId: locQ7.id,
      })),
    });
    const julRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-07',
      workingDays: '22',
    });
    const julSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: julRun.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: julRun.runId, fingerprint: julSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    const julBranchCost = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
      month: '2026-07',
    });
    expect(julBranchCost.hasBranches).toBe(true);
    expect(julBranchCost.frozen).toBe(true);
    expect(julBranchCost.frozenAt).not.toBeNull();
    expect(julBranchCost.totals.reconciliationDriftVnd).toBe('0');

    // Verify frozen DB rows cannot be mutated after approval (trigger HR_BRANCH_ALLOCATION_FROZEN)
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.payroll_branch_allocation
            SET gross_vnd = 99999999
          WHERE org_id = $1 AND run_id = $2`,
        [o.orgId, julRun.runId],
      ),
    ).rejects.toThrow(/HR_BRANCH_ALLOCATION_FROZEN/);

    // 7. Seed 2026-08 attendance:
    // - empA: 20 worked days (15 at home Q1, 5 floating at Q7 = 40h), 1 late check-in (20 min) ->
    //   policy Q1+Sales allows maxLateCount=1 => QUALIFIES for 1,000,000 VND (remaining late margin = 0)!
    //   lunch allowance = 20 * 70,000 = 1,400,000 -> 1,200,000 exempt + 200,000 taxable!
    // - empB: 14 worked days at Q1, 0 late -> matches Q1 branch policy (800,000 VND), lunch = 14 * 50,000 = 700,000 (all exempt)
    // - empC: 12 worked days at Q7, 2 late check-ins (20 min each) -> matches Sales dept policy (maxLateCount=1, 600,000 VND)
    //   => fails by exactly 1 late check-in -> qualified=false, nearMiss=true, computedAttendanceBonus='0'!
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empA,
      month: '2026-08',
      days: AUG_WORK_DAYS.map((day, idx) => ({
        day,
        workLocationId: idx < 15 ? locQ1.id : locQ7.id,
        lateMinutes: idx === 0 ? 20 : 0,
      })),
    });
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empB,
      month: '2026-08',
      days: AUG_WORK_DAYS.slice(0, 14).map((day) => ({
        day,
        workLocationId: locQ1.id,
      })),
    });
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empC,
      month: '2026-08',
      days: AUG_WORK_DAYS.slice(0, 12).map((day, idx) => ({
        day,
        workLocationId: locQ7.id,
        lateMinutes: idx < 2 ? 20 : 0,
      })),
    });

    // Record approved paid annual leave for the remaining standard working days (22 - workedDays)
    // so computeMonthlyTimesheetSnapshots sees 0 unpaid leave days for empA (20+2), empB (14+8), and empC (12+10).
    for (const [employeeId, days] of [
      [empA, '2'],
      [empB, '8'],
      [empC, '10'],
    ] as const) {
      await o.exec(o.owner, 'hr.payroll.leave.set', {
        employeeId,
        month: '2026-08',
        kind: 'annual_leave',
        days,
        approved: true,
      });
    }

    // Open 2026-08 draft run
    const augRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-08',
      workingDays: '22',
    });

    // 8. Preview attendance pay (`hr.payroll.attendance_pay.preview`)
    const preview = await o.query<HrAttendancePayPreviewResult>(o.owner, 'hr.payroll.attendance_pay.preview', {
      runId: augRun.runId,
    });
    expect(preview.runId).toBe(augRun.runId);
    expect(preview.runStatus).toBe('draft');
    expect(preview.llmCost).toBe(0);
    expect(preview.rows).toHaveLength(4);

    const rowA = preview.rows.find((e) => e.employeeId === empA)!;
    const rowB = preview.rows.find((e) => e.employeeId === empB)!;
    const rowC = preview.rows.find((e) => e.employeeId === empC)!;
    const rowNoLogs = preview.rows.find((e) => e.employeeId === empNoLogs)!;

    // Policy specificity & evaluation checks
    expect(rowA.policyScope).toBe('branch_department');
    expect(rowA.qualified).toBe(true);
    expect(rowA.nearMiss).toBe(false);
    expect(rowA.lateCount).toBe(1);
    expect(rowA.computedAttendanceBonus).toBe('1000000');
    expect(rowA.workedDays).toBe('20.00');
    expect(rowA.computedPerDayAllowanceTotal).toBe('1400000');
    expect(rowA.computedPerDayTaxExemptTotal).toBe('1200000');
    expect(rowA.computedPerDayTaxableTotal).toBe('200000');
    expect(rowA.mealPitCapExceeded).toBe(true);
    expect(rowA.perDayAllowances).toHaveLength(1);
    expect(rowA.perDayAllowances[0]!.capExceeded).toBe(true);

    expect(rowB.policyScope).toBe('branch');
    expect(rowB.qualified).toBe(true);
    expect(rowB.computedAttendanceBonus).toBe('800000');
    expect(rowB.computedPerDayAllowanceTotal).toBe('700000');
    expect(rowB.computedPerDayTaxExemptTotal).toBe('700000');
    expect(rowB.computedPerDayTaxableTotal).toBe('0');

    expect(rowC.policyScope).toBe('department');
    expect(rowC.qualified).toBe(false);
    expect(rowC.nearMiss).toBe(true);
    expect(rowC.nearMissReason).toBe('late_count_exceeded');
    expect(rowC.lateCount).toBe(2);
    expect(rowC.computedAttendanceBonus).toBe('0');

    // Employee without attendance_log rows falls back to standard working days (22.00) and gets no phantom bonus
    expect(rowNoLogs.workedDays).toBe('22.00');
    expect(rowNoLogs.qualified).toBe(false);
    expect(rowNoLogs.nearMiss).toBe(false);
    expect(rowNoLogs.computedAttendanceBonus).toBe('0');
    expect(rowNoLogs.computedPerDayAllowanceTotal).toBe('1100000');

    // Deterministic checks (llmCost: 0)
    expect(preview.deterministicChecks.some((c) => c.code === 'chuyen_can_near_miss' && c.llmCost === 0 && c.count === 1)).toBe(
      true,
    );
    expect(preview.deterministicChecks.some((c) => c.code === 'meal_pit_cap_exceeded' && c.llmCost === 0 && c.count === 1)).toBe(
      true,
    );

    // 8b. Verify S39A-1 P2 follow-ups BEFORE attendance sync (standard-days basis when attendanceWorkedDays is unset):
    //     a) runImportTimekeeping refreshes per_worked_day catalog allowances when unpaidLeaveDays changes
    const augSheetPreSync = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineBPreSync = augSheetPreSync.lines.find((l) => l.employeeId === empB)!;
    await o.exec(o.owner, 'hr.payroll.run.import_timekeeping', {
      runId: augRun.runId,
      rows: [
        {
          lineId: lineBPreSync.id,
          unpaidLeaveDays: '2',
          daysNotEmployed: '0',
          nightHours: '0',
          overtime: [],
        },
      ],
    });
    const afterTimekeeping = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineBLunchAfterTk = zHrPayrollInputs
      .parse(afterTimekeeping.lines.find((l) => l.employeeId === empB)!.inputs)
      .allowances.find((a) => a.code === 'lunch');
    // workingDays(22) - unpaidLeaveDays(2) = 20 worked days * 50,000 = 1,000,000
    expect(lineBLunchAfterTk?.amount).toBe('1000000');

    //     b) runSyncLeave batches per_worked_day refresh cleanly across multiple changed employees
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA,
      month: '2026-08',
      kind: 'unpaid_leave',
      days: '1',
    });
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empB,
      month: '2026-08',
      kind: 'unpaid_leave',
      days: '3',
    });
    await o.exec(o.owner, 'hr.payroll.run.sync_leave', { runId: augRun.runId });
    const afterLeaveSync = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    // empA: (22 - 1) * 70,000 = 1,470,000 (exempt 1,200,000)
    // empB: (22 - 3) * 50,000 = 950,000 (exempt 950,000)
    expect(
      zHrPayrollInputs
        .parse(afterLeaveSync.lines.find((l) => l.employeeId === empA)!.inputs)
        .allowances.find((a) => a.code === 'lunch')?.amount,
    ).toBe('1470000');
    expect(
      zHrPayrollInputs
        .parse(afterLeaveSync.lines.find((l) => l.employeeId === empB)!.inputs)
        .allowances.find((a) => a.code === 'lunch')?.amount,
    ).toBe('950000');

    // Clear only the temporary unpaid leave entries before attendance-pay sync so annual_leave stays intact
    const leaveRowsToClear = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_leave_entry WHERE org_id = $1 AND month = '2026-08' AND kind = 'unpaid_leave'`,
        [o.orgId],
      )
    ).rows;
    for (const lr of leaveRowsToClear) {
      await o.exec(o.owner, 'hr.payroll.leave.delete', { entryId: lr.id });
    }
    await o.exec(o.owner, 'hr.payroll.run.sync_leave', { runId: augRun.runId });

    // 9. Manually override empB's attendanceBonus before syncing, then verify sync preserves empB's manual override
    const augSheetBefore = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineB = augSheetBefore.lines.find((l) => l.employeeId === empB)!;
    const lineBInputsBefore = zHrPayrollInputs.parse(lineB.inputs);

    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineB.id,
      inputs: {
        ...lineBInputsBefore,
        attendanceBonus: '950000',
        attendanceBonusFromPolicy: false,
      },
    });

    const syncRes1 = await o.exec<HrRunSyncAttendancePayResult>(
      o.owner,
      'hr.payroll.run.sync_attendance_pay',
      { runId: augRun.runId },
    );
    expect(syncRes1.runId).toBe(augRun.runId);
    expect(syncRes1.syncedAttendanceBonusLines).toBeGreaterThanOrEqual(1);
    expect(syncRes1.syncedPerDayAllowanceLines).toBeGreaterThanOrEqual(2);
    expect(syncRes1.skippedManualOverrideLines).toBe(1);
    expect(syncRes1.branchAllocationCount).toBeGreaterThanOrEqual(2);

    const augSheetAfter1 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineAInputs1 = zHrPayrollInputs.parse(augSheetAfter1.lines.find((l) => l.employeeId === empA)!.inputs);
    const lineBInputs1 = zHrPayrollInputs.parse(augSheetAfter1.lines.find((l) => l.employeeId === empB)!.inputs);
    const lineCInputs1 = zHrPayrollInputs.parse(augSheetAfter1.lines.find((l) => l.employeeId === empC)!.inputs);

    expect(lineAInputs1.attendanceBonus).toBe('1000000');
    expect(lineAInputs1.attendanceBonusFromPolicy).toBe(true);
    expect(lineAInputs1.attendanceWorkedDays).toBe('20.00');
    expect(lineAInputs1.allowances.find((a) => a.code === 'lunch')).toMatchObject({
      amount: '1400000',
      exemptAmount: '1200000',
      prorateWithBase: false,
    });

    // Manual override on empB preserved; empNoLogs untouched (no 0.00 worked-day wipe)
    expect(lineBInputs1.attendanceBonus).toBe('950000');
    expect(lineBInputs1.attendanceBonusFromPolicy).toBe(false);
    expect(lineCInputs1.attendanceBonus).toBe('0');
    const lineNoLogsInputs1 = zHrPayrollInputs.parse(
      augSheetAfter1.lines.find((l) => l.employeeId === empNoLogs)!.inputs,
    );
    expect(lineNoLogsInputs1.attendanceWorkedDays).toBeUndefined();
    expect(lineNoLogsInputs1.allowances.find((a) => a.code === 'lunch')?.amount).toBe('1100000');

    // Invalid resetManualOverridesForLineId rejected with 404 HR_LINE_NOT_FOUND
    await expect(
      o.exec(o.owner, 'hr.payroll.run.sync_attendance_pay', {
        runId: augRun.runId,
        resetManualOverridesForLineId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'HR_LINE_NOT_FOUND', status: 404 });

    // Explicit reset overrides empB back to policy (800,000)
    const syncRes2 = await o.exec<HrRunSyncAttendancePayResult>(
      o.owner,
      'hr.payroll.run.sync_attendance_pay',
      { runId: augRun.runId, resetManualOverridesForLineId: lineB.id },
    );
    expect(syncRes2.syncedAttendanceBonusLines).toBe(1);
    expect(syncRes2.skippedManualOverrideLines).toBe(0);
    const augSheetAfter2 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineBInputs2 = zHrPayrollInputs.parse(augSheetAfter2.lines.find((l) => l.employeeId === empB)!.inputs);
    expect(lineBInputs2.attendanceBonus).toBe('800000');
    expect(lineBInputs2.attendanceBonusFromPolicy).toBe(true);

    // 10. Order-of-operations invariance: running `hr.payroll.run.recalculate` AFTER `sync_attendance_pay`
    //     MUST preserve attendance-derived workedDays (`attendanceWorkedDays`) and NOT revert lunch to standard workingDays!
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: augRun.runId });
    const afterRecalc = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineAInputsRecalc = zHrPayrollInputs.parse(afterRecalc.lines.find((l) => l.employeeId === empA)!.inputs);
    const lineBInputsRecalc = zHrPayrollInputs.parse(afterRecalc.lines.find((l) => l.employeeId === empB)!.inputs);
    expect(lineAInputsRecalc.attendanceWorkedDays).toBe('20.00');
    expect(lineAInputsRecalc.allowances.find((a) => a.code === 'lunch')?.amount).toBe('1400000');
    expect(lineBInputsRecalc.attendanceWorkedDays).toBe('14.00');
    expect(lineBInputsRecalc.allowances.find((a) => a.code === 'lunch')?.amount).toBe('700000');

    // Sync on already-approved July run must fail with 409 HR_RUN_NOT_DRAFT
    await expect(
      o.exec(o.owner, 'hr.payroll.run.sync_attendance_pay', { runId: julRun.runId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

    // Audit hygiene: zero raw VND amounts in audit_event for sync_attendance_pay
    const syncAuditRows = (
      await adminPool.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.run.sync_attendance_pay'`,
        [o.orgId],
      )
    ).rows;
    expect(syncAuditRows.length).toBeGreaterThanOrEqual(2);
    const syncAuditStr = JSON.stringify(syncAuditRows);
    expect(syncAuditStr).not.toContain('1000000');
    expect(syncAuditStr).not.toContain('1400000');
    expect(syncAuditStr).not.toContain('800000');

    // 11. Employee self-service (`hr.self.attendance_pay.get`):
    //     staffA sees own MTD Chuyen can status, active policy thresholds, remaining margins,
    //     and meal PIT cap progress with zero peer or branch payroll exposure.
    const selfA = await o.query<HrSelfAttendancePayResult>(o.staffA, 'hr.self.attendance_pay.get', {
      month: '2026-08',
    });
    expect(selfA.month).toBe('2026-08');
    expect(selfA.metrics.workedDays).toBe('20.00');
    expect(selfA.metrics.lateCount).toBe(1);
    expect(selfA.attendanceBonus?.policyScope).toBe('branch_department');
    expect(selfA.attendanceBonus?.bonusAmount).toBe('1000000');
    expect(selfA.attendanceBonus?.qualified).toBe(true);
    expect(selfA.attendanceBonus?.nearMiss).toBe(false);
    expect(selfA.attendanceBonus?.remainingMargins.lateRemaining).toBe(0);
    expect(selfA.perWorkedDayTotals.mealCapMonthlyLimit).toBe('1200000');
    expect(selfA.perWorkedDayTotals.mealAccruedAmount).toBe('1400000');
    expect(selfA.perWorkedDayTotals.mealTaxExemptUsed).toBe('1200000');
    expect(selfA.perWorkedDayTotals.taxableTotal).toBe('200000');
    expect(selfA.perWorkedDayTotals.mealCapExceeded).toBe(true);

    // Approved `unpaid_leave` row in `ludy_hr.leave_request` is counted accurately in `hr.self.attendance_pay.get`
    await adminPool.query(
      `INSERT INTO ludy_hr.leave_request (
         org_id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-09', '2026-09-05', '2026-09-05', 'unpaid_leave', 1, 'approved')`,
      [o.orgId, o.defaultLeId, empB],
    );
    const selfBSep = await o.query<HrSelfAttendancePayResult>(o.staffB, 'hr.self.attendance_pay.get', {
      month: '2026-09',
    });
    expect(selfBSep.metrics.unpaidLeaveDays).toBe('1.00');
    expect(selfBSep.attendanceBonus?.qualified).toBe(false);
    expect(selfBSep.attendanceBonus?.failedReasons).toContain('unpaid_leave_exceeded');

    // Unlinked member rejected with 403 HR_SELF_NOT_LINKED
    await expect(
      o.query(o.unlinkedMember, 'hr.self.attendance_pay.get', { month: '2026-08' }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    // 12. Multi-branch actual payroll cost & cross-branch floater allocation (`hr.payroll.branch_cost.get`)
    //     Add a large bonus spike to empC (Q7) so Q7 spikes >20% MoM vs July!
    const augSheetPreBonus = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    const lineCNow = augSheetPreBonus.lines.find((l) => l.employeeId === empC)!;
    const lineCNowInputs = zHrPayrollInputs.parse(lineCNow.inputs);
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineCNow.id,
      inputs: {
        ...lineCNowInputs,
        bonus: '10000000',
      },
    });

    const augBranchCost = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
      month: '2026-08',
    });
    expect(augBranchCost.hasBranches).toBe(true);
    expect(augBranchCost.frozen).toBe(false);
    expect(augBranchCost.totals.reconciliationDriftVnd).toBe('0');
    expect(augBranchCost.priorMonth?.month).toBe('2026-07');
    expect(augBranchCost.branches).toHaveLength(2);

    // Floater symmetry: empA worked 5 days (40h) at Q7 while home is Q1
    expect(augBranchCost.totals.floaterHoursLent).toBe('40.00');
    expect(augBranchCost.totals.floaterHoursBorrowed).toBe('40.00');
    expect(augBranchCost.totals.floaterCostLentVnd).toBe(augBranchCost.totals.floaterCostBorrowedVnd);
    expect(money(augBranchCost.totals.floaterCostLentVnd).gt(0)).toBe(true);
    expect(augBranchCost.floaterTransfers).toHaveLength(1);
    expect(augBranchCost.floaterTransfers[0]!.fromWorkLocationId).toBe(locQ1.id);
    expect(augBranchCost.floaterTransfers[0]!.toWorkLocationId).toBe(locQ7.id);
    expect(augBranchCost.floaterTransfers[0]!.hours).toBe('40.00');

    // Sum of branch employerCostVnd matches run totals to the exact VND
    const branchSum = toMoney(
      augBranchCost.branches.reduce((acc, b) => acc.plus(money(b.employerCostVnd)), money('0')),
    );
    expect(branchSum).toBe(augBranchCost.totals.employerCostVnd);

    // Q7 spiked >20% MoM vs July due to floater + 10M bonus
    const q7Row = augBranchCost.branches.find((b) => b.workLocationId === locQ7.id)!;
    expect(q7Row.momDeltaPct).not.toBeNull();
    expect(money(q7Row.momDeltaPct!).gte(money('20'))).toBe(true);
    expect(augBranchCost.deterministicChecks.some((c) => c.code === 'branch_labor_cost_spike' && c.llmCost === 0)).toBe(
      true,
    );

    // Strict RBAC on branchCost.get and branchCost.exportXlsx:
    // branch manager, L1 department manager, linked staff, and viewer ALL rejected with 403
    for (const deniedUser of [o.branchMgr, o.deptMgr, o.staffA, o.viewer]) {
      await expect(
        o.query(deniedUser, 'hr.payroll.branch_cost.get', { month: '2026-08' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(deniedUser, 'hr.payroll.branch_cost.export_xlsx', { month: '2026-08', lang: 'vi' }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 13. Formula-safe 3-sheet ExcelJS export (`hr.payroll.branch_cost.export_xlsx`) + zero raw VND in audit
    const xlsxRes = await o.exec<HrBranchPayrollCostExportResult>(
      o.owner,
      'hr.payroll.branch_cost.export_xlsx',
      { month: '2026-08', lang: 'vi' },
    );
    expect(xlsxRes.filename).toContain('2026-08');
    expect(xlsxRes.branchCount).toBe(2);
    expect(xlsxRes.totalEmployerCostVnd).toBe(augBranchCost.totals.employerCostVnd);
    const xlsxBytes = new Uint8Array(Buffer.from(xlsxRes.base64, 'base64'));
    const xlsxInspection = await inspectBranchPayrollCostWorkbook(xlsxBytes);
    expect(xlsxInspection.sheetNames).toHaveLength(3);
    expect(xlsxInspection.formulaCells).toBe(0);
    expect(xlsxInspection.stringValues.some((v) => v === "'=Chi nhanh Quan 1")).toBe(true);

    const exportAuditRows = (
      await adminPool.query<{ detail: unknown; outcome: string }>(
        `SELECT detail, outcome FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.payroll.branch_cost.export_xlsx'`,
        [o.orgId],
      )
    ).rows;
    const okExportAuditRows = exportAuditRows.filter((r) => r.outcome === 'ok');
    expect(okExportAuditRows).toHaveLength(1);
    const exportAuditStr = JSON.stringify(exportAuditRows);
    expect(exportAuditStr).not.toContain(augBranchCost.totals.employerCostVnd);
    expect(exportAuditStr).not.toContain(augBranchCost.totals.grossVnd);

    // 14. VyTasksRail deterministic watches (`hr.action_feed`):
    //     Owner/admin gets both `chuyen-can-near-miss` and `branch-cost-spike` (`llmCost: 0`, zero VND/PII);
    //     Branch manager & L1 dept manager NEVER receive either watch.
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {
      now: '2026-08-25T10:00:00+07:00',
    });
    expect(ownerFeed.llmCost).toBe(0);
    const nearMissItem = ownerFeed.items.find((i) => i.id === 'chuyen-can-near-miss');
    const branchSpikeItem = ownerFeed.items.find((i) => i.id === 'branch-cost-spike');
    expect(nearMissItem?.category).toBe('chuyen_can_near_miss');
    expect(nearMissItem?.count).toBe(1);
    expect(branchSpikeItem?.category).toBe('branch_cost_spike');
    expect(branchSpikeItem?.count).toBeGreaterThanOrEqual(1);
    const ownerFeedJson = JSON.stringify(ownerFeed);
    expect(ownerFeedJson).not.toContain('Nguyen Van An');
    expect(ownerFeedJson).not.toContain('Le Minh Cuong');
    expect(ownerFeedJson).not.toContain(augBranchCost.totals.employerCostVnd);

    const branchMgrFeed = await o.query<HrActionFeedResult>(o.branchMgr, 'hr.action_feed', {
      now: '2026-08-25T10:00:00+07:00',
    });
    expect(branchMgrFeed.items.some((i) => i.id === 'branch-cost-spike' || i.id === 'chuyen-can-near-miss')).toBe(
      false,
    );
    const deptMgrFeed = await o.query<HrActionFeedResult>(o.deptMgr, 'hr.action_feed', {
      now: '2026-08-25T10:00:00+07:00',
    });
    expect(deptMgrFeed.items.some((i) => i.id === 'branch-cost-spike' || i.id === 'chuyen-can-near-miss')).toBe(false);

    // 15. Approve August run -> atomically freezes branch allocation snapshot
    const augSheetFinal = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: augRun.runId, fingerprint: augSheetFinal.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    const augBranchFrozen = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
      month: '2026-08',
    });
    expect(augBranchFrozen.frozen).toBe(true);
    expect(augBranchFrozen.frozenAt).not.toBeNull();
    expect(augBranchFrozen.legacySnapshotMissing).toBe(false);
    expect(augBranchFrozen.totals.reconciliationDriftVnd).toBe('0');
    expect(augBranchFrozen.totals.employerCostVnd).toBe(augBranchCost.totals.employerCostVnd);

    // 16. Archiving all policies after a first sync clears previously policy-synced attendanceBonus back to 0
    //     while preserving a manual override bonus on another line.
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empA,
      month: '2026-10',
      days: OCT_WORK_DAYS.map((day) => ({ day, workLocationId: locQ1.id })),
    });
    await seedWorkedDays({
      orgId: o.orgId,
      legalEntityId: o.defaultLeId,
      employeeId: empB,
      month: '2026-10',
      days: OCT_WORK_DAYS.map((day) => ({ day, workLocationId: locQ1.id })),
    });
    for (const employeeId of [empA, empB] as const) {
      await o.exec(o.owner, 'hr.payroll.leave.set', {
        employeeId,
        month: '2026-10',
        kind: 'annual_leave',
        days: '10',
        approved: true,
      });
    }
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-10',
      workingDays: '22',
    });
    await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
      runId: octRun.runId,
    });
    const octSheetSynced = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: octRun.runId });
    const octLineA = octSheetSynced.lines.find((l) => l.employeeId === empA)!;
    const octLineB = octSheetSynced.lines.find((l) => l.employeeId === empB)!;
    expect(zHrPayrollInputs.parse(octLineA.inputs).attendanceBonus).toBe('1000000');
    expect(zHrPayrollInputs.parse(octLineA.inputs).attendanceBonusFromPolicy).toBe(true);
    expect(zHrPayrollInputs.parse(octLineA.inputs).attendanceWorkedDays).toBe('12.00');

    // Set manual override on empB before archiving all policies
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: octLineB.id,
      inputs: {
        ...zHrPayrollInputs.parse(octLineB.inputs),
        attendanceBonus: '450000',
        attendanceBonusFromPolicy: false,
      },
    });

    for (const polId of [polOrg.policyId, polDept.policyId, polBranch.policyId, polBoth.policyId]) {
      await o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.archive', { policyId: polId });
    }
    await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
      runId: octRun.runId,
    });
    const octSheetAfterArchive = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: octRun.runId });
    const octLineAAfter = zHrPayrollInputs.parse(
      octSheetAfterArchive.lines.find((l) => l.employeeId === empA)!.inputs,
    );
    const octLineBAfter = zHrPayrollInputs.parse(
      octSheetAfterArchive.lines.find((l) => l.employeeId === empB)!.inputs,
    );
    expect(octLineAAfter.attendanceBonus).toBe('0');
    expect(octLineAAfter.attendanceBonusFromPolicy).toBe(true);
    expect(octLineBAfter.attendanceBonus).toBe('450000');
    expect(octLineBAfter.attendanceBonusFromPolicy).toBe(false);

    // Removing all of empA's October logs after an earlier sync when empA has 3 unpaidLeaveDays
    // MUST reset attendanceWorkedDays to null and price lunch at (22 - 3 = 19) * 70,000 = 1,330,000 (not full 22 days).
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: octLineA.id,
      inputs: {
        ...octLineAAfter,
        unpaidLeaveDays: '3',
      },
    });
    await adminPool.query(
      `DELETE FROM ludy_hr.attendance_log
        WHERE org_id = $1 AND employee_id = $2 AND work_date >= '2026-10-01' AND work_date <= '2026-10-31'`,
      [o.orgId, empA],
    );
    const octPreviewNoLogs = await o.query<HrAttendancePayPreviewResult>(
      o.owner,
      'hr.payroll.attendance_pay.preview',
      { runId: octRun.runId },
    );
    const octPrevA = octPreviewNoLogs.rows.find((r) => r.employeeId === empA)!;
    expect(octPrevA.workedDays).toBe('19.00');
    expect(octPrevA.computedPerDayAllowanceTotal).toBe('1330000');

    await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
      runId: octRun.runId,
    });
    const octSheetNoLogs = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: octRun.runId });
    const octLineANoLogs = zHrPayrollInputs.parse(
      octSheetNoLogs.lines.find((l) => l.employeeId === empA)!.inputs,
    );
    expect(octLineANoLogs.attendanceWorkedDays).toBeNull();
    expect(octLineANoLogs.allowances.find((a) => a.code === 'lunch')?.amount).toBe('1330000');

    // 17. Legacy pre-snapshot approved run (non-draft run with zero frozen branch allocation rows)
    //     MUST NOT recompute a mutable live split; returns legacySnapshotMissing: true with empty branches.
    const novRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-11',
      workingDays: '22',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved',
              approved_by = $3::uuid,
              approved_at = now(),
              approval = '{"legacy":true}'::jsonb
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, novRun.runId, o.owner],
    );
    const novLegacyReport = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
      month: '2026-11',
    });
    expect(novLegacyReport.frozen).toBe(false);
    expect(novLegacyReport.legacySnapshotMissing).toBe(true);
    expect(novLegacyReport.branches).toEqual([]);
    expect(novLegacyReport.deterministicChecks.some((c) => c.code === 'legacy_snapshot_missing' && c.llmCost === 0)).toBe(
      true,
    );
  });
});
