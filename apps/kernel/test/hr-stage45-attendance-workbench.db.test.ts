// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-1 PostgreSQL 17 DB integration tests (#12889):
// 1. `hr.attendance.exception_workbench.read` (VN org): all 5 buckets (`missing_checkout`,
//    `geofence_kiosk_anomaly`, `attendance_correction`, `pending_overtime`, `timesheet_dispute`),
//    bucket & department filtering, Art. 107 `capRisk` flags, `prePayrollReadiness` + `canLockTimesheet`,
//    and zero `SubjectVault` unseals / zero PII leak.
// 2. `hr.attendance.exception_workbench.batch_approve_clean` (VN org): routes every approval through
//    `Runtime.execute()` (audited canonical HR commands), cumulatively skips Art. 107 cap-breaching OT
//    (`ot_cap_breach`), skips self-approvals (`self_approval`), wrong month (`wrong_month`),
//    already-approved (`not_pending`), duplicates (`duplicate`), and missing/cross-org IDs (`not_found`).
// 3. Global (`global` pack) orgs: resolves IANA `orgTimezone` cleanly (never `+07:00` or
//    `Asia/Ho_Chi_Minh`), suppresses VN Art. 107 capRisk flags/details, and approves > 40h OT cleanly.
// 4. Strict RBAC, L1 manager & active `hr_operational` delegation scoping, `le_scope` enforcement,
//    `viewer` & plain `staff` denial (403), and cross-org isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrDepartmentWritten,
  type HrSelfOvertimeSubmitResult,
  type HrTimesheetPeriodGetResult,
  type HrTimesheetPeriodPublishResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  attendanceExceptionWorkbenchBatchApproveClean,
  attendanceExceptionWorkbenchRead,
  hrCommands,
  hrQueries,
} from '@ludy/mod-hr';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const RAW_CCCD = '999000004501';
const RAW_TAX = '8012344501';
const RAW_BHXH = '7920124501';
const RAW_BANK = '19038888450101';

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 45 S45-1 Exception-First Attendance Workbench & Batch Approve Clean (#12889)', () => {
  const dbName = `ludy_test_hr45s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr45s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr45s1.test`,
        name,
      });

    const owner = await person('owner', `Owner ${tag}`);
    const admin = await person('admin', `Admin ${tag}`);
    const mgrA = await person('mgra', `Truong Phong A ${tag}`);
    const mgrB = await person('mgrb', `Truong Phong B ${tag}`);
    const branchMgr = await person('branchmgr', `Quan Ly Chi Nhanh ${tag}`);
    const delegateA = await person('dela', `Uy Quyen A ${tag}`);
    const staffA1 = await person('a1', `Nguyen Van An ${tag}`);
    const staffA2 = await person('a2', `Tran Thi Binh ${tag}`);
    const staffB1 = await person('b1', `Le Van Cuong ${tag}`);
    const viewer = await person('viewer', `Nguoi Xem ${tag}`);

    const { orgId } = await createOrg(
      rt,
      asMfa(owner),
      `Org S45 ${tag}`,
      undefined,
      undefined,
      locale,
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'member'),
              ($1, $10, 'viewer')`,
      [orgId, admin, mgrA, mgrB, branchMgr, delegateA, staffA1, staffA2, staffB1, viewer],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Actor = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const addEmp = async (opts: {
      name: string;
      userId: string;
      departmentId?: string | null;
      legalEntityId?: string;
      sealed?: boolean;
      baseWage?: string;
    }): Promise<string> => {
      const res = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: opts.legalEntityId ?? legalEntityId,
        displayName: opts.name,
        ...(opts.departmentId !== undefined ? { departmentId: opts.departmentId } : {}),
        userId: opts.userId,
        ...(opts.sealed
          ? {
              identityNumber: RAW_CCCD,
              taxCode: RAW_TAX,
              insuranceNumber: RAW_BHXH,
              bankCode: 'VCB',
              accountNumber: RAW_BANK,
            }
          : {}),
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: opts.baseWage ?? '24000000',
        },
      });
      return res.employeeId!;
    };

    return {
      tag,
      orgId,
      legalEntityId,
      owner,
      admin,
      mgrA,
      mgrB,
      branchMgr,
      delegateA,
      staffA1,
      staffA2,
      staffB1,
      viewer,
      exec,
      query,
      addEmp,
    };
  }

  it('aggregates all 5 buckets on a VN org with Art. 107 capRisk, prePayrollReadiness, filters, and zero PII unsealing', async () => {
    const o = await setupOrg('vn-buckets');
    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Van Hanh',
      code: 'OPS',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Kinh Doanh',
      code: 'SALES',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    const empA1 = await o.addEmp({
      name: 'Nguyen Van An',
      userId: o.staffA1,
      departmentId: deptA.departmentId,
      sealed: true,
    });
    const empA2 = await o.addEmp({
      name: 'Tran Thi Binh',
      userId: o.staffA2,
      departmentId: deptA.departmentId,
    });
    const empB1 = await o.addEmp({
      name: 'Le Van Cuong',
      userId: o.staffB1,
      departmentId: deptB.departmentId,
    });

    // 1. Seed missing_checkout log for empA1 on 2026-04-08
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log (
         org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, status, check_in_method
       ) VALUES ($1, $2, $3, '2026-04-08', '2026-04-08T01:30:00Z', NULL, 'missing_checkout', 'web')`,
      [o.orgId, o.legalEntityId, empA1],
    );

    // 2a. Seed geofence out_of_zone anomaly on attendance_log for empA2 on 2026-04-09
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log (
         org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at,
         worked_minutes, status, check_in_method, geofence_status, exception_status
       ) VALUES ($1, $2, $3, '2026-04-09', '2026-04-09T01:30:00Z', '2026-04-09T10:30:00Z',
                 540, 'present', 'web', 'out_of_zone', 'pending')`,
      [o.orgId, o.legalEntityId, empA2],
    );

    // 2b. Seed kiosk offline pending punch for empB1 on 2026-04-10
    const kioskDeviceId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_device (
           org_id, legal_entity_id, device_name, token_sha256, status
         ) VALUES ($1, $2, 'Kiosk Sanh Chinh', $3, 'active')
         RETURNING id`,
        [o.orgId, o.legalEntityId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_hr.kiosk_offline_punch (
         org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
         punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
       ) VALUES ($1, $2, $3, $4, $5, 'check_in', '2026-04-10T01:15:00Z', '2026-04-10T02:00:00Z', 0, true, 'pending')`,
      [o.orgId, o.legalEntityId, kioskDeviceId, empB1, randomUUID()],
    );

    // 3. Submit pending attendance correction for empA1
    const corr = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-08',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-04-08T17:30:00+07:00',
        reason: 'Quen bam ra ca',
      },
      asUser(o.staffA1),
    );

    // 4a. Clean pending OT for empA2 (4.5h)
    const cleanOt = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA2,
      'hr.self.overtime.submit',
      {
        workDate: '2026-04-11',
        hours: '4.5',
        dayType: 'weekend',
        isNight: false,
        reason: 'Chot don hang cuoi tuan',
      },
      asUser(o.staffA2),
    );

    // 4b. Art. 107 monthly cap breach for empB1: seed 36h approved OT (20h + 16h <= 24h CHECK) + submit 6h pending (42h > 40h)
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, legal_entity_id, employee_id, department_id, month, work_date, hours,
         day_type, is_night, status, reason
       ) VALUES ($1, $2, $3, $4, '2026-04', '2026-04-04', '20.00', 'weekend', false, 'approved', 'Da duyet dot 1'),
                ($1, $2, $3, $4, '2026-04', '2026-04-05', '16.00', 'weekend', false, 'approved', 'Da duyet dot 2')`,
      [o.orgId, o.legalEntityId, empB1, deptB.departmentId],
    );
    const breachOt = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffB1,
      'hr.self.overtime.submit',
      {
        workDate: '2026-04-12',
        hours: '6',
        dayType: 'weekend',
        isNight: false,
        reason: 'Vuot tran 40h thang',
      },
      asUser(o.staffB1),
    );

    // 5. Publish timesheet period for 2026-04 and dispute empA1's row
    const pub = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
      notifyEmployees: false,
    });
    const periodGet = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
    });
    const empA1Conf = periodGet.rows.find((r) => r.employeeId === empA1);
    expect(empA1Conf).toBeDefined();
    await o.exec(
      o.staffA1,
      'hr.self.timesheet.dispute',
      { confirmationId: empA1Conf!.id, reason: 'Thieu 1 ngay cong' },
      asUser(o.staffA1),
    );

    // Spy on SubjectVault to prove zero PII/salary/bank unsealing on workbench reads.
    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    const full = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );

    expect(full.orgTimezone).toBe('Asia/Ho_Chi_Minh');
    expect(full.localizationPack).toBe('vn');
    expect(full.isGlobalPack).toBe(false);
    expect(full.viewerCapability).toBe('admin');
    expect(full.counts).toEqual({
      missing_checkout: 1,
      geofence_kiosk_anomaly: 2,
      attendance_correction: 1,
      pending_overtime: 2,
      timesheet_dispute: 1,
      total: 7,
      cleanApprovableCount: 2, // corr + cleanOt (breachOt excluded because capRisk=true)
    });

    const geoLogItem = full.items.find(
      (i) => i.bucket === 'geofence_kiosk_anomaly' && i.employeeId === empA2,
    );
    expect(geoLogItem).toMatchObject({
      anomalyKind: 'geofence_outside',
      status: 'pending',
      canAct: true,
    });

    const cleanOtItem = full.items.find((i) => i.sourceId === cleanOt.requestId);
    expect(cleanOtItem).toMatchObject({
      id: `pending_overtime:${cleanOt.requestId}`,
      bucket: 'pending_overtime',
      hours: '4.5',
      canAct: true,
      batchEligible: true,
      capRisk: false,
    });

    const breachOtItem = full.items.find((i) => i.sourceId === breachOt.requestId);
    expect(breachOtItem).toMatchObject({
      id: `pending_overtime:${breachOt.requestId}`,
      bucket: 'pending_overtime',
      hours: '6',
      canAct: true,
      batchEligible: false,
      capRisk: true,
    });
    expect(breachOtItem?.capRiskDetail).toMatchObject({
      exceedsMonthly40h: true,
      monthlyOtHours: '42.00',
      annualCapHours: 200,
    });
    expect(breachOtItem?.capRiskDetail?.warningCodes).toContain('monthly_ot_exceeded');

    expect(full.prePayrollReadiness).toMatchObject({
      missingCheckoutCount: 1,
      geofenceKioskAnomalyCount: 2,
      pendingCorrectionCount: 1,
      pendingOvertimeCount: 2,
      disputedTimesheetCount: 1,
      unconfirmedTimesheetCount: 2, // empA2 & empB1 still pending confirmation
      blockerCount: 9,
      timesheetPeriodId: pub.period.id,
      timesheetStatus: 'published',
      payrollRunStatus: 'none',
      canLockTimesheet: false,
    });

    // Bucket filter returns only attendance_correction while counts keep full scope.
    const corrOnly = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, bucket: 'attendance_correction' },
    );
    expect(corrOnly.items).toHaveLength(1);
    expect(corrOnly.items[0]?.sourceId).toBe(corr.requestId);
    expect(corrOnly.counts.total).toBe(7);

    // Department filter scopes items to Dept B, and canLockTimesheet remains false (entity has blockers).
    const deptBOnly = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, departmentId: deptB.departmentId },
    );
    expect(deptBOnly.counts.geofence_kiosk_anomaly).toBe(1);
    expect(deptBOnly.counts.pending_overtime).toBe(1);
    expect(deptBOnly.counts.missing_checkout).toBe(0);
    expect(deptBOnly.prePayrollReadiness.canLockTimesheet).toBe(false);

    // Zero vault unseals and zero raw PII leakage.
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
    const serialized = JSON.stringify(full);
    expect(serialized).not.toContain(RAW_CCCD);
    expect(serialized).not.toContain(RAW_TAX);
    expect(serialized).not.toContain(RAW_BHXH);
    expect(serialized).not.toContain(RAW_BANK);

    // Clean month 2026-05: publish + all employees confirm -> canLockTimesheet = true for admin, false for L1 mgr.
    const pubMay = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.legalEntityId,
      month: '2026-05',
      notifyEmployees: false,
    });
    const mayGet = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: o.legalEntityId,
      month: '2026-05',
    });
    const userByEmp = new Map<string, string>([
      [empA1, o.staffA1],
      [empA2, o.staffA2],
      [empB1, o.staffB1],
    ]);
    for (const row of mayGet.rows) {
      const uid = userByEmp.get(row.employeeId);
      if (uid) {
        await o.exec(uid, 'hr.self.timesheet.confirm', { confirmationId: row.id }, asUser(uid));
      }
    }

    const mayAdmin = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-05', legalEntityId: o.legalEntityId },
    );
    expect(mayAdmin.prePayrollReadiness.blockerCount).toBe(0);
    expect(mayAdmin.prePayrollReadiness.canLockTimesheet).toBe(true);

    const mayMgr = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.mgrA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-05', legalEntityId: o.legalEntityId },
    );
    expect(mayMgr.prePayrollReadiness.canLockTimesheet).toBe(false);

    // Lock the clean May period -> timesheetStatus becomes 'locked' and canLockTimesheet becomes false.
    await o.exec(o.owner, 'hr.timesheet_period.lock', { periodId: pubMay.period.id });
    const mayLocked = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-05', legalEntityId: o.legalEntityId },
    );
    expect(mayLocked.prePayrollReadiness.timesheetStatus).toBe('locked');
    expect(mayLocked.prePayrollReadiness.canLockTimesheet).toBe(false);

    // Employees currently on shift today (open check-in with status='missing_checkout') MUST NOT be flagged
    // as missing_checkout until work_date < todayInOrgTz.
    const todayVn = vietnamToday(new Date());
    const currentMonth = todayVn.slice(0, 7);
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log (
         org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, status, check_in_method
       ) VALUES ($1, $2, $3, $4, now(), NULL, 'missing_checkout', 'web')`,
      [o.orgId, o.legalEntityId, empA2, todayVn],
    );
    const todayRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: currentMonth, legalEntityId: o.legalEntityId },
    );
    expect(todayRead.items.filter((i) => i.bucket === 'missing_checkout' && i.workDate === todayVn)).toEqual([]);
  }, 60_000);

  it('batch_approve_clean routes approvals through Runtime.execute() and deterministically skips self-approval, cumulative VN Art. 107 cap breach, wrong-month, non-pending, duplicate, and unknown IDs', async () => {
    const o = await setupOrg('vn-batch');

    // No department manager so submitted requests start at pending_final for direct admin approval.
    const ownerEmp = await o.addEmp({ name: 'Owner Self', userId: o.owner });
    const empA1 = await o.addEmp({ name: 'Staff A1 Batch', userId: o.staffA1 });

    // Clean correction for empA1 (2026-04)
    const cleanCorr = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-06',
        kind: 'missed_checkout',
        requestedCheckIn: '2026-04-06T08:00:00+07:00',
        requestedCheckOut: '2026-04-06T17:30:00+07:00',
        reason: 'Quen cham ra',
      },
      asUser(o.staffA1),
    );
    // Self correction for owner (2026-04) -> must be skipped with self_approval
    const selfCorr = await o.exec<HrAttendanceCorrectionActionResult>(
      o.owner,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-07',
        kind: 'missed_checkout',
        requestedCheckIn: '2026-04-07T08:00:00+07:00',
        requestedCheckOut: '2026-04-07T17:30:00+07:00',
        reason: 'Tu gui don',
      },
      asUser(o.owner),
    );

    // Seed 30h approved OT for empA1 in 2026-04 (15h + 15h respecting hours <= 24 CHECK).
    const alreadyApprovedOtId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.overtime_request (
           org_id, legal_entity_id, employee_id, month, work_date, hours,
           day_type, is_night, status, reason
         ) VALUES ($1, $2, $3, '2026-04', '2026-04-03', '15.00', 'weekend', false, 'approved', 'Da duyet dot 1'),
                  ($1, $2, $3, '2026-04', '2026-04-04', '15.00', 'weekend', false, 'approved', 'Da duyet dot 2')
         RETURNING id`,
        [o.orgId, o.legalEntityId, empA1],
      )
    ).rows[0]!.id;

    // Two pending OT requests for empA1 in 2026-04:
    // OT1 = 8h -> 30 + 8 = 38h <= 40h (clean -> APPROVED)
    // OT2 = 5h -> 38 + 5 = 43h > 40h cumulative (breach -> SKIPPED with ot_cap_breach)
    const cleanOt1 = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '8', dayType: 'weekend', isNight: false, reason: 'OT dot 1' },
      asUser(o.staffA1),
    );
    const breachOt2 = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      { workDate: '2026-04-18', hours: '5', dayType: 'weekend', isNight: false, reason: 'OT dot 2 vuot tran' },
      asUser(o.staffA1),
    );

    // Self OT for owner -> skipped with self_approval
    const selfOt = await o.exec<HrSelfOvertimeSubmitResult>(
      o.owner,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '2', dayType: 'weekend', isNight: false, reason: 'Owner self OT' },
      asUser(o.owner),
    );
    expect(ownerEmp).toBeTruthy();

    // Wrong-month OT (2026-05) -> skipped with wrong_month
    const wrongMonthOt = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      { workDate: '2026-05-02', hours: '3', dayType: 'weekend', isNight: false, reason: 'OT thang 5' },
      asUser(o.staffA1),
    );
    const missingId = randomUUID();

    const batchRes = await o.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      o.owner,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        correctionIds: [cleanCorr.requestId, cleanCorr.requestId, selfCorr.requestId, missingId],
        overtimeIds: [
          cleanOt1.requestId,
          breachOt2.requestId,
          selfOt.requestId,
          wrongMonthOt.requestId,
          alreadyApprovedOtId,
        ],
        note: 'Duyet hang loat S45',
      },
    );

    expect(batchRes.approvedCorrectionIds).toEqual([cleanCorr.requestId]);
    expect(batchRes.approvedOvertimeIds).toEqual([cleanOt1.requestId]);
    expect(batchRes.skipped).toEqual([
      { kind: 'attendance_correction', id: cleanCorr.requestId, reason: 'duplicate' },
      { kind: 'attendance_correction', id: selfCorr.requestId, reason: 'self_approval' },
      { kind: 'attendance_correction', id: missingId, reason: 'not_found' },
      { kind: 'pending_overtime', id: breachOt2.requestId, reason: 'ot_cap_breach' },
      { kind: 'pending_overtime', id: selfOt.requestId, reason: 'self_approval' },
      { kind: 'pending_overtime', id: wrongMonthOt.requestId, reason: 'wrong_month' },
      { kind: 'pending_overtime', id: alreadyApprovedOtId, reason: 'not_pending' },
    ]);

    // Verify canonical commands executed through Runtime.execute() left audit_event records.
    const auditRows = await adminPool.query<{ command: string }>(
      `SELECT command FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN (
            'hr.attendance.corrections.approve_final',
            'hr.overtime.approve_final',
            'hr.attendance.exception_workbench.batch_approve_clean'
          )`,
      [o.orgId],
    );
    const commandsSeen = new Set(auditRows.rows.map((r) => r.command));
    expect(commandsSeen.has('hr.attendance.corrections.approve_final')).toBe(true);
    expect(commandsSeen.has('hr.overtime.approve_final')).toBe(true);
    expect(commandsSeen.has('hr.attendance.exception_workbench.batch_approve_clean')).toBe(true);

    // Verify DB states: clean items approved; skipped items untouched.
    const otStates = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM ludy_hr.overtime_request WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [cleanOt1.requestId, breachOt2.requestId, selfOt.requestId]],
    );
    const otStateMap = new Map(otStates.rows.map((r) => [r.id, r.status]));
    expect(otStateMap.get(cleanOt1.requestId)).toBe('approved');
    expect(otStateMap.get(breachOt2.requestId)).toBe('pending_final');
    expect(otStateMap.get(selfOt.requestId)).toBe('pending_final');
  }, 60_000);

  it('resolves Global org timezone cleanly (never +07:00) and suppresses VN Art. 107 caps on both read and batch_approve_clean', async () => {
    const usOrg = await setupOrg('global-us', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const fallbackOrg = await setupOrg('global-xx', {
      countryCode: 'XX',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const usEmp = await usOrg.addEmp({
      name: 'Alice Global',
      userId: usOrg.staffA1,
      baseWage: '5000',
    });

    // Seed 38h approved OT (20h + 18h <= 24h CHECK) + 8h pending OT (= 46h > 40h VN monthly cap) on Global US org.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request (
         org_id, legal_entity_id, employee_id, month, work_date, hours,
         day_type, is_night, status, reason
       ) VALUES ($1, $2, $3, '2026-04', '2026-04-04', '20.00', 'weekend', false, 'approved', 'Prior OT 1'),
                ($1, $2, $3, '2026-04', '2026-04-05', '18.00', 'weekend', false, 'approved', 'Prior OT 2')`,
      [usOrg.orgId, usOrg.legalEntityId, usEmp],
    );
    const over40Ot = await usOrg.exec<HrSelfOvertimeSubmitResult>(
      usOrg.staffA1,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '8', dayType: 'weekend', isNight: false, reason: 'Launch support' },
      asUser(usOrg.staffA1),
    );

    const usRead = await usOrg.query<HrAttendanceExceptionWorkbenchReadResult>(
      usOrg.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: usOrg.legalEntityId },
    );
    expect(usRead.localizationPack).toBe('global');
    expect(usRead.isGlobalPack).toBe(true);
    expect(usRead.orgTimezone).toBe('America/New_York');
    expect(usRead.orgTimezone).not.toBe('Asia/Ho_Chi_Minh');
    expect(usRead.orgTimezone).not.toContain('+07:00');

    const otItem = usRead.items.find((i) => i.sourceId === over40Ot.requestId);
    expect(otItem).toMatchObject({
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      batchEligible: true,
      hours: '8',
    });

    // Batch approve > 40h OT succeeds cleanly on Global org without Art. 107 block.
    const usBatch = await usOrg.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      usOrg.admin,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: usOrg.legalEntityId,
        overtimeIds: [over40Ot.requestId],
      },
    );
    expect(usBatch.approvedOvertimeIds).toEqual([over40Ot.requestId]);
    expect(usBatch.skipped).toEqual([]);

    // Global fallback country 'XX' resolves to UTC (never Asia/Ho_Chi_Minh).
    const xxRead = await fallbackOrg.query<HrAttendanceExceptionWorkbenchReadResult>(
      fallbackOrg.admin,
      'hr.attendance.exception_workbench.read',
      { legalEntityId: fallbackOrg.legalEntityId },
    );
    expect(xxRead.isGlobalPack).toBe(true);
    expect(xxRead.orgTimezone).toBe('UTC');
  }, 60_000);

  it('enforces RBAC (viewer & plain staff 403), L1 manager & active hr_operational delegate scoping, le_scope, and cross-org isolation', async () => {
    const o = await setupOrg('rbac-scope');
    const org2 = await setupOrg('other-org');

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong A',
      code: 'DEPTA',
      payFunction: 'admin',
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong B',
      code: 'DEPTB',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: o.mgrB,
    });

    await o.addEmp({ name: 'Mgr A', userId: o.mgrA, departmentId: deptA.departmentId });
    await o.addEmp({ name: 'Delegate A', userId: o.delegateA, departmentId: deptA.departmentId });
    const empA1 = await o.addEmp({ name: 'Staff A1', userId: o.staffA1, departmentId: deptA.departmentId });
    await o.addEmp({ name: 'Staff A2', userId: o.staffA2, departmentId: deptA.departmentId });
    await o.addEmp({ name: 'Staff B1', userId: o.staffB1, departmentId: deptB.departmentId });

    // Branch work location managed by branchMgr (no managed departments) to verify branch_manager scope.
    const branchLocId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.work_location (
           org_id, legal_entity_id, code, name, manager_user_id
         ) VALUES ($1, $2, 'BR1', 'Chi nhanh 1', $3)
         RETURNING id`,
        [o.orgId, o.legalEntityId, o.branchMgr],
      )
    ).rows[0]!.id;
    const branchLogId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.attendance_log (
           org_id, legal_entity_id, employee_id, work_location_id, work_date,
           checked_in_at, checked_out_at, status, check_in_method
         ) VALUES ($1, $2, $3, $4, '2026-04-08', '2026-04-08T01:30:00Z', NULL, 'missing_checkout', 'web')
         RETURNING id`,
        [o.orgId, o.legalEntityId, empA1, branchLocId],
      )
    ).rows[0]!.id;
    const branchKioskId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_device (
           org_id, legal_entity_id, work_location_id, device_name, token_sha256, status
         ) VALUES ($1, $2, $3, 'Kiosk CN1', $4, 'active')
         RETURNING id`,
        [o.orgId, o.legalEntityId, branchLocId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;
    const branchPunchId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_offline_punch (
           org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
           punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
         ) VALUES ($1, $2, $3, $4, $5, 'check_in', '2026-04-10T01:15:00Z', '2026-04-10T02:00:00Z', 0, true, 'pending')
         RETURNING id`,
        [o.orgId, o.legalEntityId, branchKioskId, empA1, randomUUID()],
      )
    ).rows[0]!.id;

    // Active hr_operational delegation from mgrA -> delegateA spanning today.
    const todayVn = vietnamToday(new Date());
    await o.exec(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: o.legalEntityId,
      delegatorUserId: o.mgrA,
      delegateUserId: o.delegateA,
      startsOn: addDaysIso(todayVn, -1),
      endsOn: addDaysIso(todayVn, 2),
      note: 'Uy quyen duyet S45',
    });

    // Dept A pending_l1 correction (staffA1) + pending_l1 OT (staffA2)
    const corrA = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-06',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-04-06T17:30:00+07:00',
        reason: 'Quen cham cong Dept A',
      },
      asUser(o.staffA1),
    );
    const otA = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA2,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '3', dayType: 'weekend', isNight: false, reason: 'OT Dept A' },
      asUser(o.staffA2),
    );

    // Dept B pending_l1 correction + OT (staffB1)
    const corrB = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffB1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-06',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-04-06T17:30:00+07:00',
        reason: 'Quen cham cong Dept B',
      },
      asUser(o.staffB1),
    );
    const otB = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffB1,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '4', dayType: 'weekend', isNight: false, reason: 'OT Dept B' },
      asUser(o.staffB1),
    );

    // 1. Viewer & plain staff denied 403 on both read and batch_approve_clean.
    await expect(
      o.query(o.viewer, 'hr.attendance.exception_workbench.read', { month: '2026-04' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(
        o.viewer,
        'hr.attendance.exception_workbench.batch_approve_clean',
        { month: '2026-04', correctionIds: [corrA.requestId] },
        asUser(o.viewer),
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.staffA1, 'hr.attendance.exception_workbench.read', { month: '2026-04' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(
        o.staffA1,
        'hr.attendance.exception_workbench.batch_approve_clean',
        { month: '2026-04', correctionIds: [corrA.requestId] },
        asUser(o.staffA1),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. L1 manager (mgrA) sees ONLY Dept A items, denied 403 when querying Dept B.
    const mgrARead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.mgrA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );
    expect(mgrARead.viewerCapability).toBe('l1_manager');
    expect(mgrARead.items.map((i) => i.sourceId).sort()).toEqual([corrA.requestId, otA.requestId].sort());
    await expect(
      o.query(o.mgrA, 'hr.attendance.exception_workbench.read', {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        departmentId: deptB.departmentId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Active hr_operational delegate (delegateA) sees ONLY Dept A items and can L1-approve Dept A's correction,
    //    while Dept B's correction is skipped cleanly.
    const delegateRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.delegateA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );
    expect(delegateRead.viewerCapability).toBe('operational_delegate');
    expect(delegateRead.items.map((i) => i.sourceId).sort()).toEqual([corrA.requestId, otA.requestId].sort());

    const delegateBatch = await o.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      o.delegateA,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        correctionIds: [corrA.requestId, corrB.requestId],
        overtimeIds: [otB.requestId],
      },
      asUser(o.delegateA),
    );
    expect(delegateBatch.approvedCorrectionIds).toEqual([corrA.requestId]);
    expect(delegateBatch.approvedOvertimeIds).toEqual([]);
    expect(delegateBatch.skipped).toEqual([
      { kind: 'attendance_correction', id: corrB.requestId, reason: 'not_found' },
      { kind: 'pending_overtime', id: otB.requestId, reason: 'not_found' },
    ]);

    // 4. L1 manager (mgrA) L1-approves Dept A OT via batch_approve_clean -> advances to pending_final.
    const mgrABatch = await o.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      o.mgrA,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        overtimeIds: [otA.requestId, otB.requestId],
      },
      asUser(o.mgrA),
    );
    expect(mgrABatch.approvedOvertimeIds).toEqual([otA.requestId]);
    expect(mgrABatch.skipped).toEqual([{ kind: 'pending_overtime', id: otB.requestId, reason: 'not_found' }]);

    const otAStatus = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.overtime_request WHERE org_id = $1 AND id = $2`,
        [o.orgId, otA.requestId],
      )
    ).rows[0]?.status;
    expect(otAStatus).toBe('pending_final');

    // 4b. Branch manager (managed location, zero managed departments) sees branch missing_checkout + kiosk offline punch
    //     and cannot call batch_approve_clean (403).
    const branchRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.branchMgr,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );
    expect(branchRead.viewerCapability).toBe('branch_manager');
    expect(branchRead.counts.missing_checkout).toBe(1);
    expect(branchRead.counts.geofence_kiosk_anomaly).toBe(1);
    expect(branchRead.items.map((i) => i.sourceId).sort()).toEqual([branchLogId, branchPunchId].sort());
    const branchPunchItem = branchRead.items.find((i) => i.sourceId === branchPunchId);
    expect(branchPunchItem).toMatchObject({
      anomalyKind: 'kiosk_offline_pending',
      canAct: true,
    });
    await expect(
      o.exec(
        o.branchMgr,
        'hr.attendance.exception_workbench.batch_approve_clean',
        { month: '2026-04', legalEntityId: o.legalEntityId, correctionIds: [corrA.requestId] },
        asUser(o.branchMgr),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 5. le_scope isolation: create a branch legal entity and restrict admin ctx_le_scope to it.
    const branchLe = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh S45 LE Scope',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${branchLe.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const scopedCtx = {
        trx,
        orgId: o.orgId,
        actor: asUser(o.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
        run: async () => ({}),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => false,
        command: () => null,
        audit: () => undefined,
        emit: async () => randomUUID(),
        activity: async () => undefined,
        permissionEntity: () => undefined,
        now: new Date(),
      };

      await expect(
        attendanceExceptionWorkbenchRead.handler(
          scopedCtx as unknown as Parameters<typeof attendanceExceptionWorkbenchRead.handler>[0],
          { month: '2026-04', legalEntityId: o.legalEntityId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        attendanceExceptionWorkbenchBatchApproveClean.handler(
          scopedCtx as unknown as Parameters<typeof attendanceExceptionWorkbenchBatchApproveClean.handler>[0],
          { month: '2026-04', legalEntityId: o.legalEntityId, overtimeIds: [otA.requestId], correctionIds: [] },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Omitting legalEntityId resolves automatically to allowed branch LE with zero main LE leakage.
      const entity2Read = await attendanceExceptionWorkbenchRead.handler(
        scopedCtx as unknown as Parameters<typeof attendanceExceptionWorkbenchRead.handler>[0],
        { month: '2026-04' },
      );
      expect(entity2Read.legalEntityId).toBe(branchLe.id);
      expect(entity2Read.items).toEqual([]);
    });

    // 6. Cross-org isolation: org2 admin cannot see or approve org1 items.
    const org2Batch = await org2.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      org2.admin,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: org2.legalEntityId,
        correctionIds: [corrB.requestId],
        overtimeIds: [otB.requestId],
      },
    );
    expect(org2Batch.approvedCorrectionIds).toEqual([]);
    expect(org2Batch.approvedOvertimeIds).toEqual([]);
    expect(org2Batch.skipped).toEqual([
      { kind: 'attendance_correction', id: corrB.requestId, reason: 'not_found' },
      { kind: 'pending_overtime', id: otB.requestId, reason: 'not_found' },
    ]);
  }, 60_000);

  it('enforces #12939 follow-ups: dispute payroll-lock & terminated-employee canAct hints, correction-only pending_final lock order, exact orgTimezone kiosk month bounds + uncapped count, and unlinked hr_operational delegate payroll-lock helper', async () => {
    const o = await setupOrg('s45-followups');
    const org2 = await setupOrg('s45-followups-other');

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Ke Hoach',
      code: 'PLAN',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    // Note: o.delegateA is intentionally NOT added as a payroll_employee, NOT a dept manager,
    // and NOT a work_location manager, testing the pure unlinked hr_operational delegate path.
    const empA1 = await o.addEmp({
      name: 'Staff Active A1',
      userId: o.staffA1,
      departmentId: deptA.departmentId,
    });
    const empA2 = await o.addEmp({
      name: 'Staff Terminated A2',
      userId: o.staffA2,
      departmentId: deptA.departmentId,
    });

    const todayVn = vietnamToday(new Date());
    const delegation = await o.exec<{ id: string }>(o.owner, 'hr.approvals.delegation.create', {
      legalEntityId: o.legalEntityId,
      delegatorUserId: o.mgrA,
      delegateUserId: o.delegateA,
      startsOn: addDaysIso(todayVn, -1),
      endsOn: addDaysIso(todayVn, 2),
      note: 'Pure unlinked hr_operational delegate test',
    });

    // 1 & 2. Timesheet disputes in published period 2026-04:
    // Both empA1 (active) and empA2 (later terminated) dispute their timesheet confirmation.
    await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
      notifyEmployees: false,
    });
    const aprGet = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      legalEntityId: o.legalEntityId,
      month: '2026-04',
    });
    const confA1 = aprGet.rows.find((r) => r.employeeId === empA1)!;
    const confA2 = aprGet.rows.find((r) => r.employeeId === empA2)!;
    await o.exec(
      o.staffA1,
      'hr.self.timesheet.dispute',
      { confirmationId: confA1.id, reason: 'Thieu 0.5 cong active' },
      asUser(o.staffA1),
    );
    await o.exec(
      o.staffA2,
      'hr.self.timesheet.dispute',
      { confirmationId: confA2.id, reason: 'Thieu cong truoc nghi viec' },
      asUser(o.staffA2),
    );

    // Terminate empA2 after dispute (not erased).
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'terminated'
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, empA2],
    );

    // Unlocked payroll: non-admin L1 manager sees canAct: true for active empA1, canAct: false for terminated empA2.
    const mgrUnlocked = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.mgrA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, bucket: 'timesheet_dispute' },
    );
    const mgrA1Dispute = mgrUnlocked.items.find((i) => i.sourceId === confA1.id);
    const mgrA2Dispute = mgrUnlocked.items.find((i) => i.sourceId === confA2.id);
    expect(mgrA1Dispute?.canAct).toBe(true);
    expect(mgrA2Dispute?.canAct).toBe(false);

    // Unlocked payroll: admin can still resolve both active and non-erased terminated disputes.
    const adminUnlocked = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, bucket: 'timesheet_dispute' },
    );
    expect(adminUnlocked.items.find((i) => i.sourceId === confA1.id)?.canAct).toBe(true);
    expect(adminUnlocked.items.find((i) => i.sourceId === confA2.id)?.canAct).toBe(true);

    // 3. Correction-only pending_final batch approval: verify lockOvertimeRun is acquired BEFORE
    //    lockEmployeeErasure even when overtimeIds is empty, and approval succeeds cleanly.
    const pendingFinalCorr = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-08',
        kind: 'missed_checkout',
        requestedCheckIn: '2026-04-08T08:00:00+07:00',
        requestedCheckOut: '2026-04-08T17:30:00+07:00',
        reason: 'Correction-only pending_final lock order check',
      },
      asUser(o.staffA1),
    );
    await o.exec(
      o.mgrA,
      'hr.attendance.corrections.approve_l1',
      { requestId: pendingFinalCorr.requestId },
      asUser(o.mgrA),
    );

    const adminDb = createDb(adminPool);
    const lockOrder: string[] = [];
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const realExecutor = trx.getExecutor();
      const wrappedExecutor = new Proxy(realExecutor, {
        get(target, prop) {
          if (prop === 'executeQuery') {
            return (
              compiledQuery: Parameters<typeof realExecutor.executeQuery>[0],
              options?: Parameters<typeof realExecutor.executeQuery>[1],
            ) => {
              if (compiledQuery.sql.includes('pg_advisory_xact_lock')) {
                const keyParam = compiledQuery.parameters.find((p) => typeof p === 'string');
                if (typeof keyParam === 'string') lockOrder.push(keyParam);
              }
              return target.executeQuery(compiledQuery, options);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const wrappedTrx = new Proxy(trx, {
        get(target, prop) {
          if (prop === 'getExecutor') return () => wrappedExecutor;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const directCtx = {
        trx: wrappedTrx,
        orgId: o.orgId,
        actor: asMfa(o.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
        run: async () => ({}),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => false,
        command: () => null,
        audit: () => undefined,
        emit: async () => randomUUID(),
        activity: async () => undefined,
        permissionEntity: () => undefined,
        now: new Date(),
      };

      const dryBatch = await attendanceExceptionWorkbenchBatchApproveClean.handler(
        directCtx as unknown as Parameters<typeof attendanceExceptionWorkbenchBatchApproveClean.handler>[0],
        {
          month: '2026-04',
          legalEntityId: o.legalEntityId,
          correctionIds: [pendingFinalCorr.requestId],
          overtimeIds: [],
        },
      );
      expect(dryBatch.approvedCorrectionIds).toEqual([pendingFinalCorr.requestId]);
    });

    const firstRunLockIdx = lockOrder.findIndex((k) => k.startsWith('hr_ot_run:'));
    const firstEraseLockIdx = lockOrder.findIndex((k) => k.startsWith('hr_emp_erase:'));
    expect(firstRunLockIdx).toBeGreaterThanOrEqual(0);
    expect(firstEraseLockIdx).toBeGreaterThan(firstRunLockIdx);

    // Also run the real correction-only pending_final batch through Runtime.execute() and verify approval persisted.
    const realCorrBatch = await o.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      o.admin,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        correctionIds: [pendingFinalCorr.requestId],
        overtimeIds: [],
        note: 'Batch approve pending_final correction only',
      },
    );
    expect(realCorrBatch.approvedCorrectionIds).toEqual([pendingFinalCorr.requestId]);
    expect(realCorrBatch.approvedOvertimeIds).toEqual([]);
    expect(realCorrBatch.skipped).toEqual([]);

    // 5. Unlinked hr_operational delegate payroll-lock helper (unlocked -> locked -> cross-org/out-of-scope/revoked negative)
    //    AND 1. timesheet_dispute canAct gated on !payrollLocked.
    const l1CorrForLock = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: '2026-04-09',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-04-09T17:30:00+07:00',
        reason: 'Pending L1 correction when payroll locks',
      },
      asUser(o.staffA1),
    );
    const l1OtForLock = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      { workDate: '2026-04-11', hours: '2', dayType: 'weekend', isNight: false, reason: 'Pending L1 OT when payroll locks' },
      asUser(o.staffA1),
    );

    const branchLe = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Branch Without Delegation',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });

    const queryLockHelperAs = async (
      callerUserId: string,
      callerOrgId: string,
      targetOrgId: string,
      targetLeId: string,
      targetMonth: string,
      leScope: string[] = ['*'],
    ): Promise<boolean> => {
      let locked = false;
      await adminDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${callerOrgId}::uuid, 'actor', 'user', 'user', ${callerUserId}::uuid,
          'role', 'member', 'le_scope', ${JSON.stringify(leScope)}::jsonb, 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const { rows } = await sql<{ locked: boolean }>`
          SELECT ludy_hr.hr_stage6b_payroll_run_locked(${targetOrgId}::uuid, ${targetLeId}::uuid, ${targetMonth}) AS locked
        `.execute(trx);
        locked = rows[0]!.locked;
      });
      return locked;
    };

    // Unlinked delegate sees unlocked = false before finalized payroll run.
    expect(
      await queryLockHelperAs(o.delegateA, o.orgId, o.orgId, o.legalEntityId, '2026-04'),
    ).toBe(false);

    // Cross-org and sibling legal entity (without delegation) fail closed with 42501.
    await expect(
      queryLockHelperAs(o.delegateA, o.orgId, org2.orgId, org2.legalEntityId, '2026-04'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      queryLockHelperAs(o.delegateA, o.orgId, o.orgId, branchLe.id, '2026-04'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      queryLockHelperAs(o.delegateA, o.orgId, o.orgId, o.legalEntityId, '2026-04', [branchLe.id]),
    ).rejects.toMatchObject({ code: '42501' });

    // Finalize 2026-04 payroll run (`status = 'approved'`).
    const finalizedRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES ($1, $2, $3, '2026-04', 'draft', 22)`,
      [o.orgId, finalizedRunId, o.legalEntityId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved', approved_by = $3, approved_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, finalizedRunId, o.owner],
    );

    // Unlinked delegate now receives locked = true from the SQL helper!
    expect(
      await queryLockHelperAs(o.delegateA, o.orgId, o.orgId, o.legalEntityId, '2026-04'),
    ).toBe(true);

    // Item 1: timesheet_dispute canAct is now FALSE for both admin and L1 manager when payroll is locked.
    const adminLocked = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, bucket: 'timesheet_dispute' },
    );
    expect(adminLocked.items.find((i) => i.sourceId === confA1.id)?.canAct).toBe(false);
    expect(adminLocked.items.find((i) => i.sourceId === confA2.id)?.canAct).toBe(false);

    const mgrLocked = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.mgrA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId, bucket: 'timesheet_dispute' },
    );
    expect(mgrLocked.items.find((i) => i.sourceId === confA1.id)?.canAct).toBe(false);

    // Item 5: pure unlinked delegate workbench read reflects payrollLocked (`payrollRunStatus: 'approved'`,
    // `canAct: false`, `batchEligible: false`) and batch_approve_clean skips L1 items with `period_or_payroll_locked`.
    const delegateLockedRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.delegateA,
      'hr.attendance.exception_workbench.read',
      { month: '2026-04', legalEntityId: o.legalEntityId },
    );
    expect(delegateLockedRead.viewerCapability).toBe('operational_delegate');
    expect(delegateLockedRead.prePayrollReadiness.payrollRunStatus).toBe('approved');
    expect(delegateLockedRead.items.find((i) => i.sourceId === l1CorrForLock.requestId)).toMatchObject({
      canAct: false,
      batchEligible: false,
    });
    expect(delegateLockedRead.items.find((i) => i.sourceId === l1OtForLock.requestId)).toMatchObject({
      canAct: false,
      batchEligible: false,
    });

    const delegateLockedBatch = await o.exec<HrAttendanceExceptionWorkbenchBatchApproveCleanResult>(
      o.delegateA,
      'hr.attendance.exception_workbench.batch_approve_clean',
      {
        month: '2026-04',
        legalEntityId: o.legalEntityId,
        correctionIds: [l1CorrForLock.requestId],
        overtimeIds: [l1OtForLock.requestId],
      },
      asUser(o.delegateA),
    );
    expect(delegateLockedBatch.approvedCorrectionIds).toEqual([]);
    expect(delegateLockedBatch.approvedOvertimeIds).toEqual([]);
    expect(delegateLockedBatch.skipped).toEqual([
      { kind: 'attendance_correction', id: l1CorrForLock.requestId, reason: 'period_or_payroll_locked' },
      { kind: 'pending_overtime', id: l1OtForLock.requestId, reason: 'period_or_payroll_locked' },
    ]);

    // Revoking the delegation immediately makes hr_stage6b_payroll_run_locked fail closed with 42501.
    await o.exec(o.owner, 'hr.approvals.delegation.revoke', { delegationId: delegation.id });
    await expect(
      queryLockHelperAs(o.delegateA, o.orgId, o.orgId, o.legalEntityId, '2026-04'),
    ).rejects.toMatchObject({ code: '42501' });

    // 4. Exact orgTimezone month bounds BEFORE LIMIT 200 + uncapped entityMonthKioskPendingCount.
    //    Use VN org (Asia/Ho_Chi_Minh = UTC+7) for month 2026-06:
    //    - 2026-05-31T16:59:00Z = 2026-05-31 23:59 VN (May -> excluded)
    //    - 2026-05-31T17:00:00Z = 2026-06-01 00:00 VN (June -> included)
    //    - 2026-06-30T16:59:00Z = 2026-06-30 23:59 VN (June -> included)
    //    - 2026-06-30T17:00:00Z = 2026-07-01 00:00 VN (July -> excluded)
    //    Plus 205 pending punches on 2026-07-01 (within end+2d UTC, must NOT crowd out June rows!)
    //    and 203 more punches in June (total 205 in June -> items capped at 200, readiness count = 205).
    const kioskDeviceId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.kiosk_device (
           org_id, legal_entity_id, device_name, token_sha256, status
         ) VALUES ($1, $2, 'Kiosk Bounds Test', $3, 'active')
         RETURNING id`,
        [o.orgId, o.legalEntityId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;

    // Seed May boundary (excluded), June start & end boundaries (included), July boundary (excluded).
    await adminPool.query(
      `INSERT INTO ludy_hr.kiosk_offline_punch (
         org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
         punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
       ) VALUES
         ($1, $2, $3, $4, $5, 'check_in', '2026-05-31T16:59:00Z', '2026-05-31T17:05:00Z', 0, true, 'pending'),
         ($1, $2, $3, $4, $6, 'check_in', '2026-05-31T17:00:00Z', '2026-05-31T17:05:00Z', 0, true, 'pending'),
         ($1, $2, $3, $4, $7, 'check_in', '2026-06-30T16:59:00Z', '2026-06-30T17:05:00Z', 0, true, 'pending'),
         ($1, $2, $3, $4, $8, 'check_in', '2026-06-30T17:00:00Z', '2026-06-30T17:05:00Z', 0, true, 'pending')`,
      [o.orgId, o.legalEntityId, kioskDeviceId, empA1, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    );

    // Seed 205 pending punches on 2026-07-01 (July in VN, inside old kioskEndUtc = end + 2d).
    await adminPool.query(
      `INSERT INTO ludy_hr.kiosk_offline_punch (
         org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
         punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
       )
       SELECT $1, $2, $3, $4, gen_random_uuid(),
              'check_in',
              timestamptz '2026-07-01T01:00:00Z' + (gs * interval '1 minute'),
              timestamptz '2026-07-01T06:00:00Z',
              0, true, 'pending'
         FROM generate_series(1, 205) AS gs`,
      [o.orgId, o.legalEntityId, kioskDeviceId, empA1],
    );

    // Before adding >200 June rows, verify the 2 June boundary rows are returned cleanly and 205 July rows never crowd them out.
    const juneBoundsRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-06', legalEntityId: o.legalEntityId, bucket: 'geofence_kiosk_anomaly' },
    );
    expect(juneBoundsRead.items).toHaveLength(2);
    expect(juneBoundsRead.items.map((i) => i.workDate).sort()).toEqual(['2026-06-01', '2026-06-30']);
    expect(juneBoundsRead.prePayrollReadiness.geofenceKioskAnomalyCount).toBe(2);

    // Now seed 203 more pending punches in 2026-06 (total 205 in June) -> items capped at 200,
    // while uncapped prePayrollReadiness.geofenceKioskAnomalyCount reports exact 205.
    await adminPool.query(
      `INSERT INTO ludy_hr.kiosk_offline_punch (
         org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
         punch_kind, device_recorded_at, server_received_at, clock_skew_seconds, pin_verified, review_status
       )
       SELECT $1, $2, $3, $4, gen_random_uuid(),
              'check_in',
              timestamptz '2026-06-15T01:00:00Z' + (gs * interval '1 minute'),
              timestamptz '2026-06-15T06:00:00Z',
              0, true, 'pending'
         FROM generate_series(1, 203) AS gs`,
      [o.orgId, o.legalEntityId, kioskDeviceId, empA1],
    );

    const juneUncappedRead = await o.query<HrAttendanceExceptionWorkbenchReadResult>(
      o.admin,
      'hr.attendance.exception_workbench.read',
      { month: '2026-06', legalEntityId: o.legalEntityId, bucket: 'geofence_kiosk_anomaly' },
    );
    expect(juneUncappedRead.items).toHaveLength(200);
    expect(juneUncappedRead.counts.geofence_kiosk_anomaly).toBe(200);
    expect(juneUncappedRead.prePayrollReadiness.geofenceKioskAnomalyCount).toBe(205);
    expect(juneUncappedRead.prePayrollReadiness.canLockTimesheet).toBe(false);
  }, 60_000);
});
