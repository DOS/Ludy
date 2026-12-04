// SPDX-License-Identifier: AGPL-3.0-only
// Stage 9A DB integration & security tests (#6009) on real PostgreSQL 17:
// 1. Self-service attendance correction requests (`missed_checkin`, `missed_checkout`, `client_visit`, `time_adjustment`):
//    L1 department review + final HR approval updating `ludy_hr.attendance_log`, blocking L1 skip, anti-self-approval,
//    duplicate guard, approved business trip `cleanMatch` signal, and `Ly` anomaly/correction brief triage.
// 2. OT compensatory leave ledger (`ludy_hr.comp_off_entry`):
//    weekend/holiday OT with `creditToCompOff: true` credits `comp_off_entry` on final approval and excludes cash OT
//    from payroll (`hr.payroll.run.sync_overtime` AND `hr.attendance.rollup_to_payroll` even with Sunday attendance_log);
//    post-approval conversion via `hr.overtime.credit_comp_off`; weekday OT refused for comp-off; SQL balance trigger
//    prevents negative balance; `comp_off` leave request debits `comp_off_entry` and counts as paid leave in rollup;
//    direct `hr.payroll.leave.set` for `comp_off` refused (`HR_COMP_OFF_LEDGER_MANAGED`).
// 3. Cross-tenant RLS transaction probe (control + cross-org), PDPL `hr.payroll.employee.erase`, and `ludy_kernel.org_purge`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type AttendanceAnomalyAiReason,
  type HrAttendanceAnomaliesSnapshot,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionView,
  type HrAttendanceListResult,
  type HrAttendanceRollupResult,
  type HrCompOffListResult,
  type HrDepartmentWritten,
  type HrOvertimeActionResult,
  type HrOvertimeRequestView,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfAttendanceCorrectionListResult,
  type HrSelfCompOffBalanceResult,
  type HrSelfLeaveSubmitResult,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateAttendanceAnomaliesBrief, type AttendanceAnomaliesAi } from '../src/attendance-coworker-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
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

suite('HR Stage 9A self-service attendance corrections & OT comp-off ledger (#6009)', () => {
  const dbName = `ludy_test_hr9a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr9a', subject: `${role}-${tag}`, email: `${role}-${tag}@hr9a.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const manager = await person('mgr', 'Trưởng Phòng Kỹ Thuật');
    const staff = await person('staff', 'Nguyễn Minh Khôi');
    const otherStaff = await person('other', 'Trần Thu Hà');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 9A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`,
      [orgId, admin, manager, staff, otherStaff],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptId = (
      await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
        legalEntityId: defaultLeId,
        name: 'Phòng Kỹ Thuật',
        code: 'ENG',
      })
    ).departmentId;

    const mgrEmp = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          legalEntityId: defaultLeId,
          departmentId: deptId,
          displayName: 'Trưởng Phòng Kỹ Thuật',
          employment: {
            effectiveFrom: '2020-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '25000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: mgrEmp, userId: manager }, asMfa(owner));
    await exec(owner, 'hr.department.set_manager', { departmentId: deptId, managerUserId: manager });

    const staffEmp = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          legalEntityId: defaultLeId,
          departmentId: deptId,
          displayName: 'Nguyễn Minh Khôi',
          employment: {
            effectiveFrom: '2020-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '20000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: staffEmp, userId: staff }, asMfa(owner));

    const otherEmp = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          legalEntityId: defaultLeId,
          displayName: 'Trần Thu Hà',
          employment: {
            effectiveFrom: '2020-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '15000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: otherEmp, userId: otherStaff }, asMfa(owner));

    return {
      orgId,
      defaultLeId,
      deptId,
      owner,
      admin,
      manager,
      staff,
      otherStaff,
      mgrEmp,
      staffEmp,
      otherEmp,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const baseClient = new pg.Client({ connectionString: ADMIN as string });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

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
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const baseClient = new pg.Client({ connectionString: ADMIN });
    await baseClient.connect();
    await baseClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await baseClient.end();
  });

  it('supports attendance correction workflows, comp-off ledger invariants, payroll rollup exclusion/paid leave, RLS probe, PDPL erase, and org_purge', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();
    const targetMonth = '2026-11';
    const workDate = '2026-11-16';

    // Approve a business trip on 2026-11-16 (L1 by manager, then final by admin) so correction shows cleanMatch = true.
    const trip = await o1.exec<{ requestId: string }>(o1.staff, 'hr.self.business_trip.submit', {
      destination: 'Đà Nẵng',
      purpose: 'Triển khai khách hàng',
      startOn: workDate,
      endOn: workDate,
      estimatedAllowance: '0',
    });
    await o1.exec(o1.manager, 'hr.business_trip.approve_l1', { requestId: trip.requestId });
    await o1.exec(o1.admin, 'hr.business_trip.approve_final', { requestId: trip.requestId });

    // 1. Self-service attendance correction submission, duplicate check, anti-self-approval, L1 gate, L1 -> final approval updating attendance_log.
    const corr = await o1.exec<HrAttendanceCorrectionActionResult>(o1.staff, 'hr.self.attendance.corrections.submit', {
      attendanceDate: workDate,
      kind: 'client_visit',
      requestedCheckIn: '2026-11-16T08:30:00+07:00',
      requestedCheckOut: '2026-11-16T17:30:00+07:00',
      reason: 'Đi gặp khách hàng tại Đà Nẵng cả ngày',
    });
    expect(corr.status).toBe('pending_l1');

    await expect(
      o1.exec(o1.staff, 'hr.self.attendance.corrections.submit', {
        attendanceDate: workDate,
        kind: 'client_visit',
        requestedCheckIn: '2026-11-16T08:30:00+07:00',
        requestedCheckOut: '2026-11-16T17:30:00+07:00',
        reason: 'Trùng đơn cùng ngày',
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_CORRECTION_DUPLICATE' });

    // Admin cannot bypass pending_l1 with approve_final.
    await expect(
      o1.exec(o1.admin, 'hr.attendance.corrections.approve_final', { requestId: corr.requestId }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_CORRECTION_INVALID_STATE' });

    const selfList = await o1.query<HrSelfAttendanceCorrectionListResult>(o1.staff, 'hr.self.attendance.corrections.list', {
      month: targetMonth,
      scope: 'mine',
    });
    expect(selfList.requests[0]?.cleanMatch).toBe(true);
    expect(selfList.requests[0]?.matchesApprovedTrip).toBe(true);

    // Manager submits own correction -> cannot self-approve L1.
    const mgrCorr = await o1.exec<HrAttendanceCorrectionActionResult>(o1.manager, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-11-17',
      kind: 'missed_checkout',
      requestedCheckIn: '2026-11-17T08:30:00+07:00',
      requestedCheckOut: '2026-11-17T17:30:00+07:00',
      reason: 'Quên chấm công ra',
    });
    await expect(
      o1.exec(o1.manager, 'hr.attendance.corrections.approve_l1', { requestId: mgrCorr.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL' });
    await o1.exec(o1.manager, 'hr.self.attendance.corrections.cancel', { requestId: mgrCorr.requestId });

    // Ly attendance anomalies brief includes pendingCorrections & cleanCorrectionCount cleanly.
    const briefPorts = {
      read: (inp: { month?: string; legalEntityId?: string; lang?: 'vi' | 'en' }) =>
        o1.query<HrAttendanceAnomaliesSnapshot>(o1.admin, 'hr.attendance.anomalies.read', inp),
      record: async (m: string, le: string, aiReason: AttendanceAnomalyAiReason) => {
        await o1.exec(o1.admin, 'hr.attendance.anomalies.audit', { month: m, legalEntityId: le, aiReason });
      },
    };
    const briefAi: AttendanceAnomaliesAi = {
      budget: new DraftBudget(),
      reader: {
        attendanceAnomalies: async (inp) => ({
          summary: `Tháng ${inp.month} có ${inp.pendingCorrections?.length ?? 0} giải trình.`,
          highlights: (inp.pendingCorrections ?? []).map((p) => `${p.employeeName} (${p.attendanceDate})`),
          ai: { ok: true, reason: 'ok' },
        }),
      },
    };
    const brief = await generateAttendanceAnomaliesBrief(briefAi, briefPorts, o1.orgId, o1.admin, {
      month: targetMonth,
      lang: 'vi',
    });
    expect(brief.pendingCorrections?.length).toBe(1);
    expect(brief.cleanCorrectionCount).toBe(1);

    // L1 + final approval writes adjusted row into ludy_hr.attendance_log (08:30..17:30 = 540 mins).
    const l1Res = await o1.exec<HrAttendanceCorrectionActionResult>(o1.manager, 'hr.attendance.corrections.approve_l1', {
      requestId: corr.requestId,
      note: 'Đã xác nhận lịch công tác',
    });
    expect(l1Res.status).toBe('pending_final');

    const finalRes = await o1.exec<HrAttendanceCorrectionActionResult>(o1.admin, 'hr.attendance.corrections.approve_final', {
      requestId: corr.requestId,
      note: 'Nhân sự duyệt bảng công',
    });
    expect(finalRes.status).toBe('approved');
    expect(finalRes.attendanceLogId).toBeTruthy();

    const adminAttendance = await o1.query<HrAttendanceListResult>(o1.admin, 'hr.attendance.list', { month: targetMonth });
    const logRow = adminAttendance.logs.find((l) => l.id === finalRes.attendanceLogId);
    expect(logRow?.status).toBe('adjusted');
    expect(logRow?.workedMinutes).toBe(540);

    // Owner/admin can also cover L1 on an employee with an active department manager (non-self), keeping 2-step L1 -> final intact.
    const adminL1Corr = await o1.exec<HrAttendanceCorrectionActionResult>(o1.staff, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-11-18',
      kind: 'missed_checkin',
      requestedCheckIn: '2026-11-18T08:30:00+07:00',
      requestedCheckOut: '2026-11-18T17:30:00+07:00',
      reason: 'Quên check-in sáng',
    });
    const coveredL1 = await o1.exec<HrAttendanceCorrectionActionResult>(o1.admin, 'hr.attendance.corrections.approve_l1', {
      requestId: adminL1Corr.requestId,
      note: 'Admin duyệt thay trưởng bộ phận',
    });
    expect(coveredL1.status).toBe('pending_final');
    const coveredFinal = await o1.exec<HrAttendanceCorrectionActionResult>(o1.owner, 'hr.attendance.corrections.approve_final', {
      requestId: adminL1Corr.requestId,
    });
    expect(coveredFinal.status).toBe('approved');

    // 2. OT compensatory leave ledger: weekend OT with creditToCompOff=true skips payroll cash OT & credits comp_off_entry.
    const sundayOt = await o1.exec<HrOvertimeActionResult>(o1.staff, 'hr.self.overtime.submit', {
      workDate: '2026-11-15',
      hours: '8',
      dayType: 'weekend',
      isNight: false,
      creditToCompOff: true,
      reason: 'Trực phát hành hệ thống Chủ nhật, đổi nghỉ bù',
    });
    await o1.exec(o1.admin, 'hr.overtime.approve_final', { requestId: sundayOt.requestId });

    // Weekday OT cannot be credited to comp-off.
    const weekdayOt = await o1.exec<HrOvertimeActionResult>(o1.staff, 'hr.self.overtime.submit', {
      workDate: '2026-11-18',
      hours: '2',
      dayType: 'weekday',
      isNight: false,
      reason: 'OT ngày thường tính tiền',
    });
    await o1.exec(o1.admin, 'hr.overtime.approve_final', { requestId: weekdayOt.requestId });
    await expect(
      o1.exec(o1.admin, 'hr.overtime.credit_comp_off', { requestId: weekdayOt.requestId }),
    ).rejects.toMatchObject({ code: 'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY' });

    // Approved holiday OT without initial creditToCompOff can be converted via hr.overtime.credit_comp_off (once only).
    const holidayOt = await o1.exec<HrOvertimeActionResult>(o1.staff, 'hr.self.overtime.submit', {
      workDate: '2026-11-22',
      hours: '4',
      dayType: 'holiday',
      isNight: false,
      creditToCompOff: false,
      reason: 'Trực lễ, chuyển đổi sang nghỉ bù',
    });
    await o1.exec(o1.admin, 'hr.overtime.approve_final', { requestId: holidayOt.requestId });
    await o1.exec(o1.admin, 'hr.overtime.credit_comp_off', { requestId: holidayOt.requestId });
    await expect(
      o1.exec(o1.admin, 'hr.overtime.credit_comp_off', { requestId: holidayOt.requestId }),
    ).rejects.toMatchObject({ code: 'HR_OVERTIME_INVALID_STATE' });

    const selfBal = await o1.query<HrSelfCompOffBalanceResult>(o1.staff, 'hr.self.comp_off.balance', { limit: 20 });
    expect(selfBal.balanceHours).toBe('12');
    expect(selfBal.totalCreditedHours).toBe('12');
    expect(selfBal.availableLeaveDays).toBe('1.5');

    // SQL trigger prevents negative balance even on manual adjustment.
    await expect(
      o1.exec(o1.admin, 'hr.comp_off.adjust', {
        employeeId: o1.staffEmp,
        hoursDelta: '-20',
        note: 'Thử trừ vượt số dư',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMP_OFF_INSUFFICIENT_BALANCE' });

    // Direct payroll.leave.set for comp_off is blocked (ledger-managed only).
    await expect(
      o1.exec(o1.admin, 'hr.payroll.leave.set', {
        employeeId: o1.staffEmp,
        month: targetMonth,
        kind: 'comp_off',
        days: '1',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMP_OFF_LEDGER_MANAGED' });

    // Comp-off leave request exceeding available balance is refused; within balance reserves/debits cleanly.
    await expect(
      o1.exec(o1.staff, 'hr.self.leave.request_submit', {
        startOn: '2026-11-23',
        endOn: '2026-11-24',
        kind: 'comp_off',
        days: '2',
        reason: 'Xin nghỉ bù vượt quỹ',
      }),
    ).rejects.toMatchObject({ code: 'HR_COMP_OFF_INSUFFICIENT_BALANCE' });

    const compOffLeave = await o1.exec<HrSelfLeaveSubmitResult>(o1.staff, 'hr.self.leave.request_submit', {
      startOn: '2026-11-20',
      endOn: '2026-11-20',
      kind: 'comp_off',
      days: '1',
      reason: 'Nghỉ bù ngày 20/11',
    });
    // While pending_l1, available balance reserves 8h -> only 4h (0.5d) remains available!
    const pendingBal = await o1.query<HrSelfCompOffBalanceResult>(o1.staff, 'hr.self.comp_off.balance', { limit: 20 });
    expect(pendingBal.balanceHours).toBe('4');
    expect(pendingBal.availableLeaveDays).toBe('0.5');

    await o1.exec(o1.admin, 'hr.leave_request.approve_final', { requestId: compOffLeave.requestId });

    const selfBalAfterLeave = await o1.query<HrSelfCompOffBalanceResult>(o1.staff, 'hr.self.comp_off.balance', { limit: 20 });
    expect(selfBalAfterLeave.balanceHours).toBe('4');
    expect(selfBalAfterLeave.totalDebitedHours).toBe('8');

    // Payroll sync_overtime excludes credit_to_comp_off=true OT (only 2h weekday OT counts),
    // and attendance.rollup_to_payroll excludes comp-off Sunday log OT + counts comp_off as paid leave day (1.00).
    const run = await o1.exec<HrRunWritten>(o1.admin, 'hr.payroll.run.open', {
      legalEntityId: o1.defaultLeId,
      month: targetMonth,
      workingDays: '26',
    });
    await o1.exec(o1.admin, 'hr.payroll.run.sync_overtime', { runId: run.runId });

    const syncedSheet = await o1.query<HrRunSheet>(o1.admin, 'hr.payroll.run.sheet', { runId: run.runId });
    const syncedStaffLine = syncedSheet.lines.find((l) => l.employeeId === o1.staffEmp);
    expect(syncedStaffLine?.inputs.overtime).toEqual([
      { dayKind: 'normal_day', night: false, hours: '2' },
    ]);

    // Also add Sunday attendance_log matching the comp-off Sunday OT on 2026-11-15 -> rollup excludes Sunday comp-off hours!
    await o1.exec(o1.admin, 'hr.attendance.adjust', {
      employeeId: o1.staffEmp,
      workDate: '2026-11-15',
      checkedInAt: '2026-11-15T08:30:00+07:00',
      checkedOutAt: '2026-11-15T16:30:00+07:00',
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Chấm công ngày trực Chủ nhật đã quy đổi nghỉ bù',
    });
    const rollup = await o1.exec<HrAttendanceRollupResult>(o1.admin, 'hr.attendance.rollup_to_payroll', { runId: run.runId });
    const staffRollup = rollup.rows.find((r) => r.employeeId === o1.staffEmp);
    expect(staffRollup?.paidLeaveDays).toBe('1');
    expect(staffRollup?.overtimeHours).toBe('0');

    // Double-payout check: when rollup_to_payroll has already populated Sunday cash OT (overtimeFromRequests=false),
    // converting a Sunday OT request to comp-off still deducts those Sunday cash OT hours from the open draft pay line!
    const sundayRollupOt = await o1.exec<HrOvertimeActionResult>(o1.staff, 'hr.self.overtime.submit', {
      workDate: '2026-11-29',
      hours: '4',
      dayType: 'weekend',
      isNight: false,
      creditToCompOff: false,
      reason: 'Trực Chủ nhật cuối tháng',
    });
    await o1.exec(o1.admin, 'hr.overtime.approve_final', { requestId: sundayRollupOt.requestId });
    await o1.exec(o1.admin, 'hr.attendance.adjust', {
      employeeId: o1.staffEmp,
      workDate: '2026-11-29',
      checkedInAt: '2026-11-29T08:00:00+07:00',
      checkedOutAt: '2026-11-29T12:00:00+07:00',
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Chấm công Chủ nhật 29/11',
    });
    const rollupBeforeConvert = await o1.exec<HrAttendanceRollupResult>(o1.admin, 'hr.attendance.rollup_to_payroll', { runId: run.runId });
    expect(rollupBeforeConvert.rows.find((r) => r.employeeId === o1.staffEmp)?.overtimeHours).toBe('4');

    await o1.exec(o1.admin, 'hr.overtime.credit_comp_off', { requestId: sundayRollupOt.requestId });
    const sheetAfterConvert = await o1.query<HrRunSheet>(o1.admin, 'hr.payroll.run.sheet', { runId: run.runId });
    const staffLineAfterConvert = sheetAfterConvert.lines.find((l) => l.employeeId === o1.staffEmp);
    const overtimeInputs = (staffLineAfterConvert?.inputs.overtime ?? []) as ReadonlyArray<{
      dayKind: string;
      night: boolean;
      hours: string;
    }>;
    expect(overtimeInputs.some((e) => e.dayKind === 'weekly_rest_day')).toBe(false);

    // Once a month's payroll_run is approved/paid/closed, overtime.approve_final with creditToCompOff=true is refused!
    const lockRunPrep = await adminPool.connect();
    try {
      await lockRunPrep.query('BEGIN');
      await lockRunPrep.query('SET LOCAL session_replication_role = replica');
      await lockRunPrep.query(
        `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = NOW() WHERE org_id = $1 AND id = $2`,
        [o1.orgId, run.runId, o1.owner],
      );
      await lockRunPrep.query('COMMIT');
    } finally {
      lockRunPrep.release();
    }
    const lockedSundayOt = await o1.exec<HrOvertimeActionResult>(o1.staff, 'hr.self.overtime.submit', {
      workDate: '2026-11-08',
      hours: '4',
      dayType: 'weekend',
      isNight: false,
      creditToCompOff: true,
      reason: 'OT sau khi bảng lương đã duyệt',
    });
    await expect(
      o1.exec(o1.admin, 'hr.overtime.approve_final', { requestId: lockedSundayOt.requestId, creditToCompOff: true }),
    ).rejects.toMatchObject({ code: 'HR_OVERTIME_INVALID_STATE' });

    // Once a month's payroll_run is approved/paid/closed, attendance.corrections.approve_final is also refused!
    const lockedCorr = await o1.exec<HrAttendanceCorrectionActionResult>(o1.staff, 'hr.self.attendance.corrections.submit', {
      kind: 'time_adjustment',
      attendanceDate: '2026-11-12',
      requestedCheckIn: '2026-11-12T08:30:00+07:00',
      requestedCheckOut: '2026-11-12T17:30:00+07:00',
      reason: 'Giải trình công sau khi bảng lương đã duyệt',
    });
    await o1.exec(o1.manager, 'hr.attendance.corrections.approve_l1', { requestId: lockedCorr.requestId });
    await expect(
      o1.exec(o1.admin, 'hr.attendance.corrections.approve_final', { requestId: lockedCorr.requestId }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_CORRECTION_INVALID_STATE' });

    // Verify OT queue view exposes creditToCompOff cleanly.
    const otList = await o1.query<HrOvertimeRequestView[]>(o1.admin, 'hr.overtime.list', { month: targetMonth });
    expect(otList.find((r) => r.id === sundayOt.requestId)?.creditToCompOff).toBe(true);
    expect(otList.find((r) => r.id === holidayOt.requestId)?.creditToCompOff).toBe(true);
    expect(otList.find((r) => r.id === weekdayOt.requestId)?.creditToCompOff).toBe(false);

    // 3. Cross-tenant & transactional RLS isolation check (positive control in o1, zero leakage in o2).
    const o2CorrList = await o2.query<HrAttendanceCorrectionView[]>(o2.admin, 'hr.attendance.corrections.list', {
      month: targetMonth,
    });
    expect(o2CorrList).toEqual([]);
    const o2CompOff = await o2.query<HrCompOffListResult>(o2.admin, 'hr.comp_off.list', {});
    expect(o2CompOff.entries).toEqual([]);

    const rlsClient = await appPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await enterUser(rlsClient, o1.admin, o1.orgId);
      const ownCorr = await rlsClient.query(`SELECT id FROM ludy_hr.attendance_correction_request WHERE org_id = $1`, [o1.orgId]);
      const ownComp = await rlsClient.query(`SELECT id FROM ludy_hr.comp_off_entry WHERE org_id = $1`, [o1.orgId]);
      expect(ownCorr.rowCount).toBeGreaterThanOrEqual(1);
      expect(ownComp.rowCount).toBeGreaterThanOrEqual(1);
      await rlsClient.query('ROLLBACK');

      await rlsClient.query('BEGIN');
      await enterUser(rlsClient, o2.admin, o2.orgId);
      const leakedCorr = await rlsClient.query(`SELECT id FROM ludy_hr.attendance_correction_request WHERE org_id = $1`, [
        o1.orgId,
      ]);
      const leakedComp = await rlsClient.query(`SELECT id FROM ludy_hr.comp_off_entry WHERE org_id = $1`, [o1.orgId]);
      expect(leakedCorr.rowCount).toBe(0);
      expect(leakedComp.rowCount).toBe(0);
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }

    // 4. PDPL employee erasure scrubs reason/decision_note/note; org_purge deletes both tables cleanly.
    await o1.exec(o1.owner, 'hr.payroll.employee.end', { employeeId: o1.staffEmp, endedOn: '2026-12-31' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, o1.staffEmp],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.staffEmp }, asMfa(o1.owner));

    const erasedCorr = (
      await adminPool.query<{ reason: string | null; decision_note: string | null }>(
        `SELECT reason, decision_note FROM ludy_hr.attendance_correction_request WHERE org_id = $1 AND id = $2`,
        [o1.orgId, corr.requestId],
      )
    ).rows[0]!;
    expect(erasedCorr.reason).toBeNull();
    expect(erasedCorr.decision_note).toBeNull();

    const erasedNotes = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.comp_off_entry WHERE org_id = $1 AND employee_id = $2 AND note IS NOT NULL`,
        [o1.orgId, o1.staffEmp],
      )
    ).rows[0]!.c;
    expect(erasedNotes).toBe('0');

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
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
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 9A cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.attendance_correction_request', 'ludy_hr.comp_off_entry']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o1.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });

  it('enforces the 24h paired span bound on single-sided attendance corrections at submit and final approval (#6311)', async () => {
    const o = await setupOrg();

    // 1. Submit rejects single-sided requestedCheckOut > 24h after existing attendance_log.checked_in_at.
    await o.exec(o.admin, 'hr.attendance.adjust', {
      employeeId: o.staffEmp,
      workDate: '2026-11-05',
      checkedInAt: '2026-11-05T08:00:00+07:00',
      checkedOutAt: null,
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Seed check-in for submit 24h checkout guard',
    });
    await expect(
      o.exec(o.staff, 'hr.self.attendance.corrections.submit', {
        attendanceDate: '2026-11-05',
        kind: 'missed_checkout',
        requestedCheckOut: '2026-11-06T10:00:00+07:00',
        reason: 'Bổ sung giờ ra vượt quá 24 giờ',
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_TIME_INVALID', status: 422 });

    const logAfterOutSubmitFail = (
      await adminPool.query<{ checked_out_at: Date | null; worked_minutes: number | null; status: string }>(
        `SELECT checked_out_at, worked_minutes, status FROM ludy_hr.attendance_log WHERE org_id = $1 AND employee_id = $2 AND work_date = $3`,
        [o.orgId, o.staffEmp, '2026-11-05'],
      )
    ).rows[0]!;
    expect(logAfterOutSubmitFail.checked_out_at).toBeNull();
    expect(logAfterOutSubmitFail.worked_minutes).toBeNull();
    expect(logAfterOutSubmitFail.status).toBe('adjusted');

    // 2. Submit rejects single-sided requestedCheckIn > 24h before existing attendance_log.checked_out_at.
    await o.exec(o.admin, 'hr.attendance.adjust', {
      employeeId: o.staffEmp,
      workDate: '2026-11-06',
      checkedInAt: null,
      checkedOutAt: '2026-11-07T10:00:00+07:00',
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Seed check-out for submit 24h checkin guard',
    });
    await expect(
      o.exec(o.staff, 'hr.self.attendance.corrections.submit', {
        attendanceDate: '2026-11-06',
        kind: 'missed_checkin',
        requestedCheckIn: '2026-11-06T08:00:00+07:00',
        reason: 'Bổ sung giờ vào cách giờ ra quá 24 giờ',
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_TIME_INVALID', status: 422 });

    const logAfterInSubmitFail = (
      await adminPool.query<{ checked_in_at: Date | null; checked_out_at: Date | null }>(
        `SELECT checked_in_at, checked_out_at FROM ludy_hr.attendance_log WHERE org_id = $1 AND employee_id = $2 AND work_date = $3`,
        [o.orgId, o.staffEmp, '2026-11-06'],
      )
    ).rows[0]!;
    expect(logAfterInSubmitFail.checked_in_at).toBeNull();
    expect(logAfterInSubmitFail.checked_out_at?.toISOString()).toBe(new Date('2026-11-07T10:00:00+07:00').toISOString());

    // 3. Final approval rejects single-sided requestedCheckOut > 24h when attendance_log gains checked_in_at before approve_final.
    const outCorr = await o.exec<HrAttendanceCorrectionActionResult>(o.staff, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-11-10',
      kind: 'missed_checkout',
      requestedCheckOut: '2026-11-11T10:00:00+07:00',
      reason: 'Quên chấm công ra ca đêm',
    });
    await o.exec(o.admin, 'hr.attendance.adjust', {
      employeeId: o.staffEmp,
      workDate: '2026-11-10',
      checkedInAt: '2026-11-10T08:00:00+07:00',
      checkedOutAt: null,
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Check-in added after correction submit',
    });
    await o.exec(o.manager, 'hr.attendance.corrections.approve_l1', { requestId: outCorr.requestId });
    await expect(
      o.exec(o.admin, 'hr.attendance.corrections.approve_final', { requestId: outCorr.requestId }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_TIME_INVALID', status: 422 });

    const logAfterOutApproveFail = (
      await adminPool.query<{ checked_out_at: Date | null; worked_minutes: number | null }>(
        `SELECT checked_out_at, worked_minutes FROM ludy_hr.attendance_log WHERE org_id = $1 AND employee_id = $2 AND work_date = $3`,
        [o.orgId, o.staffEmp, '2026-11-10'],
      )
    ).rows[0]!;
    expect(logAfterOutApproveFail.checked_out_at).toBeNull();
    expect(logAfterOutApproveFail.worked_minutes).toBeNull();

    // 4. Final approval rejects single-sided requestedCheckIn > 24h when attendance_log gains checked_out_at before approve_final.
    const inCorr = await o.exec<HrAttendanceCorrectionActionResult>(o.staff, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-11-11',
      kind: 'missed_checkin',
      requestedCheckIn: '2026-11-11T08:00:00+07:00',
      reason: 'Quên chấm công vào ca',
    });
    await o.exec(o.admin, 'hr.attendance.adjust', {
      employeeId: o.staffEmp,
      workDate: '2026-11-11',
      checkedInAt: null,
      checkedOutAt: '2026-11-12T10:00:00+07:00',
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Check-out added after correction submit',
    });
    await o.exec(o.manager, 'hr.attendance.corrections.approve_l1', { requestId: inCorr.requestId });
    await expect(
      o.exec(o.admin, 'hr.attendance.corrections.approve_final', { requestId: inCorr.requestId }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_TIME_INVALID', status: 422 });

    const logAfterInApproveFail = (
      await adminPool.query<{ checked_in_at: Date | null; checked_out_at: Date | null }>(
        `SELECT checked_in_at, checked_out_at FROM ludy_hr.attendance_log WHERE org_id = $1 AND employee_id = $2 AND work_date = $3`,
        [o.orgId, o.staffEmp, '2026-11-11'],
      )
    ).rows[0]!;
    expect(logAfterInApproveFail.checked_in_at).toBeNull();
    expect(logAfterInApproveFail.checked_out_at?.toISOString()).toBe(new Date('2026-11-12T10:00:00+07:00').toISOString());

    // 5. Exact 24h overnight pair (nextCheckOut - nextCheckIn === 24h) succeeds with worked_minutes = 1440.
    await o.exec(o.admin, 'hr.attendance.adjust', {
      employeeId: o.staffEmp,
      workDate: '2026-11-04',
      checkedInAt: '2026-11-04T08:00:00+07:00',
      checkedOutAt: null,
      checkInMethod: 'manual',
      status: 'adjusted',
      note: 'Seed check-in for exact 24h overnight pair',
    });
    const exact24hCorr = await o.exec<HrAttendanceCorrectionActionResult>(o.staff, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-11-04',
      kind: 'missed_checkout',
      requestedCheckOut: '2026-11-05T08:00:00+07:00',
      reason: 'Trực đủ 24 giờ qua đêm',
    });
    await o.exec(o.manager, 'hr.attendance.corrections.approve_l1', { requestId: exact24hCorr.requestId });
    const exact24hApproved = await o.exec<HrAttendanceCorrectionActionResult>(
      o.admin,
      'hr.attendance.corrections.approve_final',
      { requestId: exact24hCorr.requestId },
    );
    expect(exact24hApproved.status).toBe('approved');
    expect(exact24hApproved.attendanceLogId).toBeTruthy();

    const exact24hLog = (
      await adminPool.query<{ worked_minutes: number | null; status: string }>(
        `SELECT worked_minutes, status FROM ludy_hr.attendance_log WHERE org_id = $1 AND id = $2`,
        [o.orgId, exact24hApproved.attendanceLogId],
      )
    ).rows[0]!;
    expect(exact24hLog.worked_minutes).toBe(1440);
    expect(exact24hLog.status).toBe('adjusted');
  });
});
