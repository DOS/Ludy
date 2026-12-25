// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-1 PostgreSQL 17 DB integration tests (#12703):
// 1. `hr.self.leave.preview` (VN + Global `global` packs): holiday & compensatory workday exclusion,
//    single-month and 0.5-day validation, balance + Q1 carryover + comp-off decimal.js math,
//    unpaid payroll deduction preview (self-select `payroll_line` only, zero `SubjectVault` unseals,
//    zero `payroll_employment` access, `attendanceBonusAtRisk`), and privacy-safe `teamOverlap`.
// 2. `hr.team.leave_calendar.read`: 2-week / month views, <= 93-day span cap, `whoIsOutToday`,
//    `next14DaysStrip`, strict `staff_peer` privacy (zero teammate `kind`/`reason`/pending leak),
//    `l1_manager` direct + active `hr_operational` delegation scoping (`canApprove`/`canReject`,
//    `isSelfBlocked`, `coverageBeforePct`/`coverageAfterPct`, `teammateOverlaps`),
//    `hr_admin` + `workLocationId` branch filtering (and non-admin 403), `le_scope` isolation,
//    `viewer`/unlinked 403, and cross-org isolation.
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
  type HrApprovalDelegationView,
  type HrDepartmentWritten,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfLeavePreviewResult,
  type HrSelfLeaveSubmitResult,
  type HrSelfTripSubmitResult,
  type HrTeamLeaveCalendarReadResult,
  type HrWorkLocationView,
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
import { hrCommands, hrQueries, teamLeaveCalendarRead } from '@ludy/mod-hr';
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

const RAW_CCCD = '079095000001';
const RAW_TAX = '8012344201';
const RAW_BHXH = '7920124401';
const RAW_BANK = '19038888440101';

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/** Picks a second date in the same calendar month as `todayVn` so single-month leave rules hold year-round. */
function sameMonthNeighbor(todayVn: string): string {
  const day = Number(todayVn.slice(8, 10));
  return day <= 25 ? addDaysIso(todayVn, 1) : addDaysIso(todayVn, -1);
}

suite('HR Stage 44 S44-1 Leave Preview & Team OOO Calendar Aggregators (#12703)', () => {
  const dbName = `ludy_test_hr44s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr44s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr44s1.test`,
        name,
      });

    const owner = await person('owner', `Owner ${tag}`);
    const admin = await person('admin', `Admin ${tag}`);
    const mgrA = await person('mgra', `Truong Phong A ${tag}`);
    const mgrB = await person('mgrb', `Truong Phong B ${tag}`);
    const delegateA = await person('dela', `Uy Quyen A ${tag}`);
    const staffA1 = await person('a1', `Nguyen Van An ${tag}`);
    const staffA2 = await person('a2', `Tran Thi Binh ${tag}`);
    const staffB1 = await person('b1', `Le Van Cuong ${tag}`);
    const unlinked = await person('unlinked', `Chua Lien Ket ${tag}`);
    const viewer = await person('viewer', `Nguoi Xem ${tag}`);

    const { orgId } = await createOrg(
      rt,
      asMfa(owner),
      `Org S44 ${tag}`,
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
      [orgId, admin, mgrA, mgrB, delegateA, staffA1, staffA2, staffB1, unlinked, viewer],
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

    return {
      tag,
      orgId,
      legalEntityId,
      owner,
      admin,
      mgrA,
      mgrB,
      delegateA,
      staffA1,
      staffA2,
      staffB1,
      unlinked,
      viewer,
      exec,
      query,
    };
  }

  it('previews VN leave accurately: holidays/compensatory overrides, carryover & comp-off decimal math, unpaid payroll deduction without unsealing, bonus risk, and privacy-safe overlap', async () => {
    const o = await setupOrg('vn-preview');

    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong San Pham',
      code: 'PROD',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });

    // 4 active employees in Dept A: mgrA, staffA1, staffA2, delegateA.
    const addEmp = async (
      name: string,
      userId: string,
      baseWage: string,
      effectiveFrom: string,
      sealed = false,
    ) => {
      const res = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: name,
        departmentId: deptA.departmentId,
        userId,
        ...(sealed
          ? {
              identityNumber: RAW_CCCD,
              taxCode: RAW_TAX,
              insuranceNumber: RAW_BHXH,
              bankCode: 'VCB',
              accountNumber: RAW_BANK,
            }
          : {}),
        employment: {
          effectiveFrom,
          contractType: 'indefinite',
          region: 'I',
          baseWage,
        },
      });
      return res.employeeId!;
    };

    await addEmp('Mgr A Preview', o.mgrA, '30000000', '2025-01-01');
    const empA1 = await addEmp('Staff A1 Preview', o.staffA1, '26000000', '2025-01-01', true);
    await addEmp('Staff A2 Preview', o.staffA2, '20000000', '2025-01-01');
    await addEmp('Delegate A Preview', o.delegateA, '20000000', '2025-01-01');

    // Holiday overrides in April 2026:
    // 2026-04-26 (Sun, Hung Kings statutory) -> compensatory_workday
    // 2026-04-28 (Tue) -> org holiday
    // 2026-04-30 (Thu) -> VN statutory holiday (Reunification Day)
    await o.exec(o.owner, 'hr.attendance.holidays.upsert', {
      legalEntityId: o.legalEntityId,
      overrideDate: '2026-04-26',
      kind: 'compensatory_workday',
      label: 'Lam bu le 30/4',
    });
    await o.exec(o.owner, 'hr.attendance.holidays.upsert', {
      legalEntityId: o.legalEntityId,
      overrideDate: '2026-04-28',
      kind: 'holiday',
      label: 'Nghi cong ty S44',
    });

    // Seed Q1 carryover for empA1 (2025 -> 2026, max 4 days, committed -> opening_balance = 4 in 2026-01).
    await o.exec(o.owner, 'hr.payroll.leave.carryover.preview', {
      fromYear: 2025,
      toYear: 2026,
      legalEntityId: o.legalEntityId,
      employeeIds: [empA1],
      maxCarryoverDays: '4',
      expiryMonthDay: '03-31',
      payoutMode: 'none',
    });
    await o.exec(o.owner, 'hr.payroll.leave.carryover.commit', {
      fromYear: 2025,
      toYear: 2026,
      legalEntityId: o.legalEntityId,
    });
    // Record 2.5 approved annual leave days in 2026-02 (leaves 1.5 carryover remaining for Q1).
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: empA1,
      month: '2026-02',
      kind: 'annual_leave',
      days: '2.5',
      approved: true,
    });

    // Credit 12 comp-off hours for empA1.
    await o.exec(o.owner, 'hr.comp_off.adjust', {
      employeeId: empA1,
      hoursDelta: '12',
      workDate: '2026-02-14',
      note: 'OT cuoi tuan',
    });

    // Staff A2 has an approved sickness_bhxh leave on 2026-04-27..2026-04-29 with a private medical reason.
    const a2Leave = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: '2026-04-27',
        endOn: '2026-04-29',
        kind: 'sickness_bhxh',
        days: '2',
        reason: 'BI MAT Y TE KHONG DUOC LEAK',
      },
      asUser(o.staffA2),
    );
    await o.exec(o.mgrA, 'hr.leave_request.approve_l1', { requestId: a2Leave.requestId }, asUser(o.mgrA));
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: a2Leave.requestId });

    // Create active attendance bonus policy (max unpaid leave = 1 day -> requesting 1.5 triggers risk).
    await o.exec(o.owner, 'hr.payroll.attendance_bonus_policy.create', {
      legalEntityId: o.legalEntityId,
      name: 'Chuyen can S44',
      bonusAmount: '500000',
      maxLateCount: 3,
      maxEarlyLeaveCount: 3,
      maxUnpaidLeaveDays: '1',
      minWorkedDays: '20',
      allowMissingCheckout: false,
      effectiveFrom: '2026-01-01',
    });

    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // 1. Validation checks: single-month, 0.5-day step, days > span, unlinked 403, viewer 403.
    await expect(
      o.query(o.staffA1, 'hr.self.leave.preview', {
        startOn: '2026-04-29',
        endOn: '2026-05-02',
        kind: 'annual_leave',
      }),
    ).rejects.toThrow();

    await expect(
      o.query(o.staffA1, 'hr.self.leave.preview', {
        startOn: '2026-04-27',
        endOn: '2026-04-27',
        kind: 'annual_leave',
        days: '0.25',
      }),
    ).rejects.toThrow();

    await expect(
      o.query(o.staffA1, 'hr.self.leave.preview', {
        startOn: '2026-04-27',
        endOn: '2026-04-27',
        kind: 'annual_leave',
        days: '2',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_DAYS_EXCEED_SPAN', status: 422 });

    await expect(
      o.query(o.unlinked, 'hr.self.leave.preview', {
        startOn: '2026-04-27',
        endOn: '2026-04-27',
        kind: 'annual_leave',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    await expect(
      o.query(o.viewer, 'hr.self.leave.preview', {
        startOn: '2026-04-27',
        endOn: '2026-04-27',
        kind: 'annual_leave',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Preview annual_leave across holiday + compensatory workday + teammate overlap:
    // 2026-04-26 (comp workday) .. 2026-04-30 (VN statutory holiday), with 2026-04-28 org holiday -> 3 workdays.
    const aprilPreview = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-04-26',
        endOn: '2026-04-30',
        kind: 'annual_leave',
      },
    );
    expect(aprilPreview.effectiveWorkdays).toBe(3);
    expect(aprilPreview.requestedDays).toBe('3');
    expect(aprilPreview.excludedHolidayCount).toBe(2);
    expect(aprilPreview.compensatoryWorkdayCount).toBe(1);
    expect(aprilPreview.holidaysInRange.map((h) => `${h.date}:${h.source}`)).toEqual([
      '2026-04-26:org_compensatory_workday',
      '2026-04-28:org_holiday',
      '2026-04-30:statutory',
    ]);
    // Balance: 12 entitlement + 4 opening - 2.5 taken = 13.5 before, 10.5 after; April > Mar 31 so carryoverUsedDays = '0'.
    expect(aprilPreview.balancePreview).toEqual({
      beforeDays: '13.5',
      afterDays: '10.5',
      carryoverUsedDays: '0',
      compOffBeforeHours: '12',
      compOffAfterHours: '12',
      exceedsBalance: false,
    });
    // Team overlap: 4 headcount, staffA2 is out (1/4 -> 75% before, 2/4 -> 50% after, riskLevel = 'risk').
    expect(aprilPreview.teamOverlap.departmentId).toBe(deptA.departmentId);
    expect(aprilPreview.teamOverlap.activeHeadcount).toBe(4);
    expect(aprilPreview.teamOverlap.overlappingCount).toBe(1);
    expect(aprilPreview.teamOverlap.coveragePctBefore).toBe(75);
    expect(aprilPreview.teamOverlap.coveragePctAfter).toBe(50);
    expect(aprilPreview.teamOverlap.riskLevel).toBe('risk');
    expect(aprilPreview.teamOverlap.overlappingMembers).toHaveLength(1);
    expect(aprilPreview.teamOverlap.overlappingMembers[0]).toMatchObject({
      employeeName: 'Staff A2 Preview',
      startOn: '2026-04-27',
      endOn: '2026-04-29',
      source: 'leave',
    });
    // Strict peer privacy: zero medical/kind/reason strings leaked anywhere in payload!
    const aprilJson = JSON.stringify(aprilPreview);
    expect(aprilJson).not.toContain('sickness_bhxh');
    expect(aprilJson).not.toContain('BI MAT Y TE');
    expect(aprilPreview.payrollImpact).toEqual({
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'paid_no_deduction',
      estimatedDeductionAmount: '0',
      dailyRateBasis: null,
      attendanceBonusAtRisk: false,
      noteCode: 'paid_leave_no_deduction',
    });

    // 3. Q1 carryover preview (member RLS fallback via opening_balance):
    // 4 carried - 2.5 taken in Feb = 1.5 carryover left; requesting 3 days in Mar uses '1.5' carryover.
    const q1Preview = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-03-09',
        endOn: '2026-03-11',
        kind: 'annual_leave',
      },
    );
    expect(q1Preview.balancePreview.carryoverUsedDays).toBe('1.5');
    expect(q1Preview.balancePreview.beforeDays).toBe('13.5');
    expect(q1Preview.balancePreview.afterDays).toBe('10.5');

    // Exceeds annual balance check: requesting 14 days when 13.5 remaining.
    const exceedAnnual = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-06-01',
        endOn: '2026-06-20',
        kind: 'annual_leave',
        days: '14',
      },
    );
    expect(exceedAnnual.balancePreview.beforeDays).toBe('13.5');
    expect(exceedAnnual.balancePreview.afterDays).toBe('-0.5');
    expect(exceedAnnual.balancePreview.exceedsBalance).toBe(true);

    // 4. Comp-off preview: 12h available; 1.5 days * 8h = 12h exact (OK); 2 days * 8h = 16h (exceeds).
    const compOffExact = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'comp_off',
        days: '1.5',
      },
    );
    expect(compOffExact.balancePreview.compOffBeforeHours).toBe('12');
    expect(compOffExact.balancePreview.compOffAfterHours).toBe('0');
    expect(compOffExact.balancePreview.exceedsBalance).toBe(false);
    expect(compOffExact.payrollImpact.impactKind).toBe('paid_no_deduction');

    const compOffExceed = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'comp_off',
        days: '2',
      },
    );
    expect(compOffExceed.balancePreview.compOffAfterHours).toBe('-4');
    expect(compOffExceed.balancePreview.exceedsBalance).toBe(true);

    // 5. Unpaid leave preview BEFORE any approved payroll run -> null deduction, bonus at risk.
    const unpaidNoPayslip = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'unpaid_leave',
        days: '1.5',
      },
    );
    expect(unpaidNoPayslip.payrollImpact).toEqual({
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'unpaid_prorata',
      estimatedDeductionAmount: null,
      dailyRateBasis: null,
      attendanceBonusAtRisk: true,
      noteCode: 'unpaid_no_prior_payslip',
    });

    // Open & approve a 2026-03 payroll run (26 working days, baseWage 26,000,000 -> dailyRate 1,000,000 VND).
    const marRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-03',
      legalEntityId: o.legalEntityId,
      workingDays: '26',
    });
    const marSheet = await o.query<HrRunSheet>(
      o.owner,
      'hr.payroll.run.sheet',
      { runId: marRun.runId },
      asMfa(o.owner),
    );
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: marRun.runId,
      fingerprint: marSheet.fingerprint,
      acceptFlags: true,
    });
    openSpy.mockClear();
    unwrapSpy.mockClear();

    // Unpaid leave preview AFTER approved payslip: 1.5 days * 1,000,000 = 1,500,000 VND.
    const unpaidWithPayslip = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'unpaid_leave',
        days: '1.5',
      },
    );
    expect(unpaidWithPayslip.payrollImpact).toEqual({
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'unpaid_prorata',
      estimatedDeductionAmount: '1500000',
      dailyRateBasis: '1000000',
      attendanceBonusAtRisk: true,
      noteCode: 'unpaid_prorata_estimated',
    });

    // 0.5 day unpaid is <= maxUnpaidLeaveDays ('1') -> attendanceBonusAtRisk = false, deduction = 500,000 VND.
    const unpaidHalfDay = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-04',
        kind: 'unpaid_leave',
        days: '0.5',
      },
    );
    expect(unpaidHalfDay.payrollImpact.estimatedDeductionAmount).toBe('500000');
    expect(unpaidHalfDay.payrollImpact.attendanceBonusAtRisk).toBe(false);

    // 5b. Reconstruct full monthly daily rate accurately when latest payslip had prior unpaid days
    //     + a prorated allowance (base 26M + 2.6M prorated allowance = 28.6M / 26 = 1,100,000 VND/day;
    //     non-prorated 1M allowance excluded; 13 unpaid days last month must NOT halve the daily rate!).
    const aprRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-04',
      legalEntityId: o.legalEntityId,
      workingDays: '26',
    });
    const aprSheetBefore = await o.query<HrRunSheet>(
      o.owner,
      'hr.payroll.run.sheet',
      { runId: aprRun.runId },
      asMfa(o.owner),
    );
    const empA1AprLine = aprSheetBefore.lines.find((l) => l.employeeId === empA1)!;
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: empA1AprLine.id,
      inputs: {
        unpaidLeaveDays: '13',
        allowances: [
          {
            label: 'Phu cap chuc vu',
            amount: '2600000',
            type: 'other',
            namedInContract: true,
            prorateWithBase: true,
          },
          {
            label: 'Phu cap dien thoai co dinh',
            amount: '1000000',
            type: 'other',
            namedInContract: false,
            prorateWithBase: false,
          },
        ],
      },
    });
    const aprSheetAfter = await o.query<HrRunSheet>(
      o.owner,
      'hr.payroll.run.sheet',
      { runId: aprRun.runId },
      asMfa(o.owner),
    );
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: aprRun.runId,
      fingerprint: aprSheetAfter.fingerprint,
      acceptFlags: true,
    });
    openSpy.mockClear();
    unwrapSpy.mockClear();

    const unpaidReconstructed = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'unpaid_leave',
        days: '2',
      },
    );
    expect(unpaidReconstructed.payrollImpact).toEqual({
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'unpaid_prorata',
      estimatedDeductionAmount: '2200000',
      dailyRateBasis: '1100000',
      attendanceBonusAtRisk: true,
      noteCode: 'unpaid_prorata_estimated',
    });

    // 5c. Hourly employee: unpaid leave preview returns null daily rate & deduction (no daily proration).
    const empHourlyRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Staff Hourly Preview',
      departmentId: deptA.departmentId,
      userId: o.staffB1,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        payBasis: 'hourly',
        baseWage: '0',
        hourlyRate: '100000',
      },
    });
    const mayHourlyRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      month: '2026-05',
      legalEntityId: o.legalEntityId,
      workingDays: '26',
    });
    const maySheet0 = await o.query<HrRunSheet>(
      o.owner,
      'hr.payroll.run.sheet',
      { runId: mayHourlyRun.runId },
      asMfa(o.owner),
    );
    const hourlyLine = maySheet0.lines.find((l) => l.employeeId === empHourlyRes.employeeId)!;
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: hourlyLine.id,
      inputs: { workedHours: '160' },
    });
    const maySheet1 = await o.query<HrRunSheet>(
      o.owner,
      'hr.payroll.run.sheet',
      { runId: mayHourlyRun.runId },
      asMfa(o.owner),
    );
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: mayHourlyRun.runId,
      fingerprint: maySheet1.fingerprint,
      acceptFlags: true,
    });
    openSpy.mockClear();
    unwrapSpy.mockClear();

    const hourlyUnpaid = await o.query<HrSelfLeavePreviewResult>(
      o.staffB1,
      'hr.self.leave.preview',
      {
        startOn: '2026-06-08',
        endOn: '2026-06-08',
        kind: 'unpaid_leave',
        days: '1',
      },
    );
    expect(hourlyUnpaid.payrollImpact.impactKind).toBe('unpaid_prorata');
    expect(hourlyUnpaid.payrollImpact.dailyRateBasis).toBeNull();
    expect(hourlyUnpaid.payrollImpact.estimatedDeductionAmount).toBeNull();
    expect(hourlyUnpaid.payrollImpact.noteCode).toBe('unpaid_no_prior_payslip');

    // 6. VN BHXH sickness leave impact.
    const vnSick = await o.query<HrSelfLeavePreviewResult>(
      o.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'sickness_bhxh',
      },
    );
    expect(vnSick.payrollImpact).toEqual({
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'vn_bhxh_fund',
      estimatedDeductionAmount: null,
      dailyRateBasis: null,
      attendanceBonusAtRisk: false,
      noteCode: 'vn_bhxh_social_insurance_fund',
    });

    // ZERO SubjectVault unseals across all preview calls!
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
  }, 60_000);

  it('previews Global (global, USD) pack without VN statutory holidays and computes exact USD decimal proration', async () => {
    const g = await setupOrg('global-preview', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    await oAddGlobalEmp(g);

    async function oAddGlobalEmp(org: typeof g) {
      await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.add', {
        legalEntityId: org.legalEntityId,
        displayName: 'Alex Global Staff',
        userId: org.staffA1,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '5200.00',
        },
      });
    }

    // Without overrides, 2026-04-27..2026-04-30 (Mon..Thu) has 0 VN holidays in Global pack -> 4 workdays.
    const globalApr = await g.query<HrSelfLeavePreviewResult>(
      g.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-04-27',
        endOn: '2026-04-30',
        kind: 'annual_leave',
      },
    );
    expect(globalApr.effectiveWorkdays).toBe(4);
    expect(globalApr.excludedHolidayCount).toBe(0);
    expect(globalApr.holidaysInRange).toEqual([]);
    expect(globalApr.payrollImpact.localizationPack).toBe('global');
    expect(globalApr.payrollImpact.currency).toBe('USD');

    // Add a Global org holiday on 2026-04-29 -> 3 workdays, 1 org_holiday.
    await g.exec(g.owner, 'hr.attendance.holidays.upsert', {
      legalEntityId: g.legalEntityId,
      overrideDate: '2026-04-29',
      kind: 'holiday',
      label: 'Global Company Day',
    });
    const globalAprWithOrgHoliday = await g.query<HrSelfLeavePreviewResult>(
      g.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-04-27',
        endOn: '2026-04-30',
        kind: 'annual_leave',
      },
    );
    expect(globalAprWithOrgHoliday.effectiveWorkdays).toBe(3);
    expect(globalAprWithOrgHoliday.excludedHolidayCount).toBe(1);
    expect(globalAprWithOrgHoliday.holidaysInRange).toHaveLength(1);
    expect(globalAprWithOrgHoliday.holidaysInRange[0]).toMatchObject({
      date: '2026-04-29',
      source: 'org_holiday',
    });

    // Global statutory/medical leave impact returns global_statutory_or_unpaid (never VN BHXH).
    const globalMed = await g.query<HrSelfLeavePreviewResult>(
      g.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'sickness_bhxh',
      },
    );
    expect(globalMed.payrollImpact).toEqual({
      localizationPack: 'global',
      currency: 'USD',
      impactKind: 'global_statutory_or_unpaid',
      estimatedDeductionAmount: null,
      dailyRateBasis: null,
      attendanceBonusAtRisk: false,
      noteCode: 'global_statutory_or_unpaid_policy',
    });

    // Open & approve a Global USD payroll run (workingDays: '26', baseWage: 5200.00 -> 200.00 USD/day).
    const usdRun = await g.exec<HrRunWritten>(g.owner, 'hr.payroll.run.open', {
      month: '2026-03',
      legalEntityId: g.legalEntityId,
      workingDays: '26',
    });
    const usdSheet = await g.query<HrRunSheet>(
      g.owner,
      'hr.payroll.run.sheet',
      { runId: usdRun.runId },
      asMfa(g.owner),
    );
    await g.exec<HrRunWritten>(g.owner, 'hr.payroll.run.approve', {
      runId: usdRun.runId,
      fingerprint: usdSheet.fingerprint,
      acceptFlags: true,
    });

    // 1.5 days unpaid in USD -> 300.00 USD deduction, 200.00 USD daily basis.
    const globalUnpaid = await g.query<HrSelfLeavePreviewResult>(
      g.staffA1,
      'hr.self.leave.preview',
      {
        startOn: '2026-05-04',
        endOn: '2026-05-05',
        kind: 'unpaid_leave',
        days: '1.5',
      },
    );
    expect(globalUnpaid.payrollImpact).toEqual({
      localizationPack: 'global',
      currency: 'USD',
      impactKind: 'unpaid_prorata',
      estimatedDeductionAmount: '300.00',
      dailyRateBasis: '200.00',
      attendanceBonusAtRisk: false,
      noteCode: 'unpaid_prorata_estimated',
    });
  }, 60_000);

  it('returns role-differentiated team leave calendar with strict peer privacy, L1 manager/delegate scoping, admin branch filter, le_scope, and cross-org isolation', async () => {
    const o = await setupOrg('calendar-roles');
    const otherOrg = await setupOrg('calendar-other');
    const todayVn = vietnamToday(new Date());
    const neighborDay = sameMonthNeighbor(todayVn);
    const rangeStart = todayVn < neighborDay ? todayVn : neighborDay;
    const rangeEnd = addDaysIso(rangeStart, 13);

    // Work locations (branches) for admin filter tests.
    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      legalEntityId: o.legalEntityId,
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
    });
    const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      legalEntityId: o.legalEntityId,
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
    });

    // Two departments: Dept A (mgrA) and Dept B (mgrB).
    const deptA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Kinh Doanh',
      code: 'SALES',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: o.mgrA,
    });
    const deptB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Ke Toan',
      code: 'ACC',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: o.mgrB,
    });

    const addEmp = async (
      org: typeof o,
      displayName: string,
      userId: string,
      departmentId: string,
      homeLocationId?: string,
    ) => {
      const res = await org.exec<HrWritten>(org.owner, 'hr.payroll.employee.add', {
        legalEntityId: org.legalEntityId,
        displayName,
        departmentId,
        userId,
        ...(homeLocationId ? { homeLocationId } : {}),
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '22000000',
        },
      });
      return res.employeeId!;
    };

    // Dept A (4 active): mgrA (Q1), delegateA (Q1), staffA1 (Q1), staffA2 (Q7)
    // Dept B (2 active): mgrB (Q7), staffB1 (Q7)
    await addEmp(o, 'Mgr A Cal', o.mgrA, deptA.departmentId, locQ1.id);
    await addEmp(o, 'Delegate A Cal', o.delegateA, deptA.departmentId, locQ1.id);
    await addEmp(o, 'Staff A1 Cal', o.staffA1, deptA.departmentId, locQ1.id);
    await addEmp(o, 'Staff A2 Cal', o.staffA2, deptA.departmentId, locQ7.id);
    await addEmp(o, 'Mgr B Cal', o.mgrB, deptB.departmentId, locQ7.id);
    await addEmp(o, 'Staff B1 Cal', o.staffB1, deptB.departmentId, locQ7.id);

    // Other org employee + leave (must never leak into o).
    const otherDept = await otherOrg.exec<HrDepartmentWritten>(otherOrg.owner, 'hr.department.add', {
      name: 'Other Org Dept',
      code: 'OTH',
      payFunction: 'admin',
    });
    await addEmp(otherOrg, 'Other Org Staff', otherOrg.staffA1, otherDept.departmentId);
    const otherLeave = await otherOrg.exec<HrSelfLeaveSubmitResult>(
      otherOrg.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: todayVn,
        endOn: todayVn,
        kind: 'annual_leave',
        days: '1',
        reason: 'OTHER_ORG_SECRET_REASON',
      },
      asUser(otherOrg.staffA1),
    );
    await otherOrg.exec(otherOrg.owner, 'hr.leave_request.approve_final', {
      requestId: otherLeave.requestId,
    });

    // Active hr_operational delegation from mgrA -> delegateA.
    await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.delegateA,
        startsOn: addDaysIso(todayVn, -1),
        endsOn: addDaysIso(todayVn, 7),
        note: 'Uy quyen duyet phep S44',
      },
      asUser(o.mgrA),
    );

    // 1. Approved leave for staffA2 today (Q7, Dept A) with sensitive reason.
    const a2Approved = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: todayVn,
        endOn: todayVn,
        kind: 'sickness_bhxh',
        days: '1',
        reason: 'SENSITIVE_MEDICAL_A2',
      },
      asUser(o.staffA2),
    );
    await o.exec(o.mgrA, 'hr.leave_request.approve_l1', { requestId: a2Approved.requestId }, asUser(o.mgrA));
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: a2Approved.requestId });

    // 2. Pending L1 leave for staffA1 today (Q1, Dept A) overlapping staffA2.
    const a1Pending = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: todayVn,
        endOn: todayVn,
        kind: 'annual_leave',
        days: '1',
        reason: 'STAFF_A1_PERSONAL_PLAN',
      },
      asUser(o.staffA1),
    );

    // 3. Pending L1 leave for delegateA on neighborDay (Q1, Dept A) -> delegateA MUST see isSelfBlocked = true!
    const delPending = await o.exec<HrSelfLeaveSubmitResult>(
      o.delegateA,
      'hr.self.leave.request_submit',
      {
        startOn: neighborDay,
        endOn: neighborDay,
        kind: 'personal_paid',
        days: '1',
        reason: 'DELEGATE_SELF_LEAVE',
      },
      asUser(o.delegateA),
    );

    // 4. Approved leave + Pending L1 leave in Dept B (staffB1, Q7) -> Dept A manager MUST NOT see kind/reason/pending!
    const b1Approved = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffB1,
      'hr.self.leave.request_submit',
      {
        startOn: todayVn,
        endOn: todayVn,
        kind: 'maternity_bhxh',
        days: '1',
        reason: 'SENSITIVE_MATERNITY_B1',
      },
      asUser(o.staffB1),
    );
    await o.exec(o.mgrB, 'hr.leave_request.approve_l1', { requestId: b1Approved.requestId }, asUser(o.mgrB));
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: b1Approved.requestId });

    const b1Pending = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffB1,
      'hr.self.leave.request_submit',
      {
        startOn: neighborDay,
        endOn: neighborDay,
        kind: 'unpaid_leave',
        days: '1',
        reason: 'SECRET_PENDING_B1',
      },
      asUser(o.staffB1),
    );

    // 5. Approved business trip for mgrB spanning todayVn and neighborDay -> appears as source: 'trip'
    //    with kind: null, reason: null, and overlaps staffB1's pending leave on neighborDay.
    const tripStart = todayVn < neighborDay ? todayVn : neighborDay;
    const tripEnd = todayVn < neighborDay ? neighborDay : todayVn;
    const mgrBTrip = await o.exec<HrSelfTripSubmitResult>(
      o.mgrB,
      'hr.self.business_trip.submit',
      {
        destination: 'Da Nang',
        purpose: 'Hop khach hang S44',
        startOn: tripStart,
        endOn: tripEnd,
        estimatedAllowance: '1000000',
      },
      asUser(o.mgrB),
    );
    await o.exec(o.owner, 'hr.business_trip.approve_final', { requestId: mgrBTrip.requestId });

    const openSpy = vi.spyOn(subjectVault, 'open');
    const unwrapSpy = vi.spyOn(subjectVault, 'unwrap');

    // Guard checks: > 93 days span rejected, viewer 403, unlinked 403, non-admin workLocationId 403.
    await expect(
      o.query(o.owner, 'hr.team.leave_calendar.read', {
        startOn: '2026-01-01',
        endOn: '2026-05-01',
        viewMode: 'month',
      }),
    ).rejects.toThrow();

    await expect(
      o.query(o.viewer, 'hr.team.leave_calendar.read', {
        startOn: rangeStart,
        endOn: rangeEnd,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      o.query(o.unlinked, 'hr.team.leave_calendar.read', {
        startOn: rangeStart,
        endOn: rangeEnd,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    await expect(
      o.query(o.staffA1, 'hr.team.leave_calendar.read', {
        startOn: rangeStart,
        endOn: rangeEnd,
        workLocationId: locQ1.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // A. `staff_peer` view (staffA1):
    const peerCal = await o.query<HrTeamLeaveCalendarReadResult>(
      o.staffA1,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        viewMode: 'two_week',
      },
    );
    expect(peerCal.viewerCapability).toBe('staff_peer');
    expect(peerCal.localizationPack).toBe('vn');
    expect(peerCal.workLocations).toEqual([]);
    expect(peerCal.next14DaysStrip).toHaveLength(14);
    expect(peerCal.whoIsOutToday.map((i) => i.requestId)).toEqual(
      expect.arrayContaining([a2Approved.requestId, b1Approved.requestId, mgrBTrip.requestId]),
    );
    expect(peerCal.whoIsOutToday.some((i) => i.requestId === otherLeave.requestId)).toBe(false);

    // Peer sees own pending leave with isSelf=true, canCancel=true, canAct=false.
    const ownEntry = peerCal.entries.find((e) => e.id === a1Pending.requestId);
    expect(ownEntry).toMatchObject({
      status: 'pending_l1',
      isSelf: true,
      kind: 'annual_leave',
      reason: 'STAFF_A1_PERSONAL_PLAN',
      canCancel: true,
      canAct: false,
      canApprove: false,
      canReject: false,
      approvalStage: 'l1',
      coverageBeforePct: null,
      coverageAfterPct: null,
    });
    // Peer MUST NOT see teammates' pending leaves (delPending, b1Pending).
    expect(peerCal.entries.find((e) => e.id === delPending.requestId)).toBeUndefined();
    expect(peerCal.entries.find((e) => e.id === b1Pending.requestId)).toBeUndefined();
    // Teammates' approved leaves are strictly redacted (kind=null, reason=null, canAct=false).
    const peerA2 = peerCal.entries.find((e) => e.id === a2Approved.requestId);
    expect(peerA2).toMatchObject({
      source: 'leave',
      status: 'approved',
      isSelf: false,
      kind: null,
      reason: null,
      workLocationId: null,
      canAct: false,
      canApprove: false,
      canReject: false,
      canCancel: false,
      approvalStage: null,
    });
    const peerJson = JSON.stringify(peerCal);
    expect(peerJson).not.toContain('SENSITIVE_MEDICAL_A2');
    expect(peerJson).not.toContain('SENSITIVE_MATERNITY_B1');
    expect(peerJson).not.toContain('SECRET_PENDING_B1');
    expect(peerJson).not.toContain('DELEGATE_SELF_LEAVE');
    expect(peerJson).not.toContain('OTHER_ORG_SECRET_REASON');

    // B. `l1_manager` via active `hr_operational` delegation (delegateA):
    const delCal = await o.query<HrTeamLeaveCalendarReadResult>(
      o.delegateA,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        viewMode: 'two_week',
      },
    );
    expect(delCal.viewerCapability).toBe('l1_manager');
    // DelegateA can approve/reject staffA1's pending L1 request in Dept A, with coverage math & overlap!
    const delA1Entry = delCal.entries.find((e) => e.id === a1Pending.requestId);
    expect(delA1Entry).toMatchObject({
      status: 'pending_l1',
      kind: 'annual_leave',
      canAct: true,
      canApprove: true,
      canReject: true,
      approvalStage: 'l1',
      isSelfBlocked: false,
      coverageBeforePct: 75,
      coverageAfterPct: 50,
    });
    expect(delA1Entry!.teammateOverlaps).toHaveLength(1);
    expect(delA1Entry!.teammateOverlaps[0]!.requestId).toBe(a2Approved.requestId);

    // DelegateA's OWN pending request in Dept A MUST have isSelfBlocked=true, canApprove=false, canCancel=true!
    const delOwnEntry = delCal.entries.find((e) => e.id === delPending.requestId);
    expect(delOwnEntry).toMatchObject({
      isSelf: true,
      isSelfBlocked: true,
      canAct: false,
      canApprove: false,
      canReject: false,
      canCancel: true,
      approvalStage: 'l1',
    });

    // DelegateA MUST NOT see Dept B pending or Dept B sensitive kind/reason!
    expect(delCal.entries.find((e) => e.id === b1Pending.requestId)).toBeUndefined();
    const delB1Approved = delCal.entries.find((e) => e.id === b1Approved.requestId);
    expect(delB1Approved).toMatchObject({
      status: 'approved',
      kind: null,
      reason: null,
      canAct: false,
    });
    expect(JSON.stringify(delCal)).not.toContain('SENSITIVE_MATERNITY_B1');
    expect(JSON.stringify(delCal)).not.toContain('SECRET_PENDING_B1');

    // C. `hr_admin` view + `workLocationId` branch filter:
    const adminAll = await o.query<HrTeamLeaveCalendarReadResult>(
      o.admin,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        viewMode: 'month',
      },
      asMfa(o.admin),
    );
    expect(adminAll.viewerCapability).toBe('hr_admin');
    expect(adminAll.workLocations.map((w) => w.id)).toEqual(
      expect.arrayContaining([locQ1.id, locQ7.id]),
    );
    // Admin sees both Dept A & Dept B pending requests with full approval metadata.
    expect(adminAll.entries.find((e) => e.id === a1Pending.requestId)).toMatchObject({
      kind: 'annual_leave',
      workLocationId: locQ1.id,
      canApprove: true,
      canReject: true,
    });
    expect(adminAll.entries.find((e) => e.id === b1Pending.requestId)).toMatchObject({
      kind: 'unpaid_leave',
      workLocationId: locQ7.id,
      canApprove: true,
      canReject: true,
    });

    // Filter by branch Q1 -> only Q1 employees (staffA1, delegateA) appear; Q7 (staffA2, staffB1, mgrB) excluded!
    const adminQ1 = await o.query<HrTeamLeaveCalendarReadResult>(
      o.admin,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        viewMode: 'two_week',
        workLocationId: locQ1.id,
      },
      asMfa(o.admin),
    );
    expect(adminQ1.entries.every((e) => e.workLocationId === locQ1.id)).toBe(true);
    expect(adminQ1.entries.map((e) => e.id)).toEqual(
      expect.arrayContaining([a1Pending.requestId, delPending.requestId]),
    );
    expect(adminQ1.entries.find((e) => e.id === a2Approved.requestId)).toBeUndefined();
    expect(adminQ1.entries.find((e) => e.id === b1Pending.requestId)).toBeUndefined();
    expect(adminQ1.whoIsOutToday).toEqual([]);
    // 3 active employees in Q1 (mgrA, delegateA, staffA1).
    expect(adminQ1.next14DaysStrip[0]!.activeHeadcount).toBe(3);

    // includePending: false hides pending rows while keeping approved rows.
    const adminApprovedOnly = await o.query<HrTeamLeaveCalendarReadResult>(
      o.admin,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        includePending: false,
      },
      asMfa(o.admin),
    );
    expect(adminApprovedOnly.entries.every((e) => e.status === 'approved')).toBe(true);
    expect(adminApprovedOnly.entries.find((e) => e.id === a1Pending.requestId)).toBeUndefined();

    // Distant-month view (> 107 days from todayVn) splits calendar and 14-day strip queries without truncation.
    const distantStart = addDaysIso(todayVn, 400);
    const distantEnd = addDaysIso(distantStart, 27);
    const adminDistant = await o.query<HrTeamLeaveCalendarReadResult>(
      o.admin,
      'hr.team.leave_calendar.read',
      {
        startOn: distantStart,
        endOn: distantEnd,
        viewMode: 'month',
      },
      asMfa(o.admin),
    );
    expect(adminDistant.entries).toEqual([]);
    expect(adminDistant.whoIsOutToday.map((i) => i.requestId)).toEqual(
      expect.arrayContaining([a2Approved.requestId, b1Approved.requestId, mgrBTrip.requestId]),
    );
    expect(adminDistant.next14DaysStrip).toHaveLength(14);
    expect(adminDistant.next14DaysStrip[0]!.approvedCount).toBe(3);

    // Window-edge crossing test: pending request spans [2027-07-10..2027-07-20], calendar shows
    // [2027-07-01..2027-07-14] (outside todayVn 14-day strip too), and teammate has approved leave
    // on [2027-07-16..2027-07-20] (beyond window end!). Coverage & overlaps MUST reflect full span.
    const edgeA2Approved = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: '2027-07-16',
        endOn: '2027-07-20',
        kind: 'annual_leave',
        days: '3',
        reason: 'Edge window approved overlap',
      },
      asUser(o.staffA2),
    );
    await o.exec(o.mgrA, 'hr.leave_request.approve_l1', { requestId: edgeA2Approved.requestId }, asUser(o.mgrA));
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: edgeA2Approved.requestId });

    const edgeA1Pending = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA1,
      'hr.self.leave.request_submit',
      {
        startOn: '2027-07-10',
        endOn: '2027-07-20',
        kind: 'annual_leave',
        days: '7',
        reason: 'Crosses two-week window end',
      },
      asUser(o.staffA1),
    );

    const edgeCal = await o.query<HrTeamLeaveCalendarReadResult>(
      o.mgrA,
      'hr.team.leave_calendar.read',
      {
        startOn: '2027-07-01',
        endOn: '2027-07-14',
        viewMode: 'two_week',
      },
    );
    const edgeEntry = edgeCal.entries.find((e) => e.id === edgeA1Pending.requestId);
    expect(edgeEntry).toMatchObject({
      canApprove: true,
      coverageBeforePct: 75,
      coverageAfterPct: 50,
    });
    expect(edgeEntry!.teammateOverlaps.map((ov) => ov.requestId)).toContain(
      edgeA2Approved.requestId,
    );
    // Out-of-window approved overhang MUST NOT pollute visible calendar entries.
    expect(edgeCal.entries.find((e) => e.id === edgeA2Approved.requestId)).toBeUndefined();

    // Unlinked L1 delegate fallback test: delegate `o.unlinked` (NO payroll_employee row ->
    // hasTeamVisRow = false) delegated from `o.mgrB` MUST still see approved teammate business
    // trips in `whoIsOutToday`, `entries`, and pending-leave `teammateOverlaps` / coverage!
    await o.exec<HrApprovalDelegationView>(
      o.mgrB,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.unlinked,
        startsOn: addDaysIso(todayVn, -1),
        endsOn: addDaysIso(todayVn, 7),
        note: 'Unlinked delegate Dept B S44',
      },
      asUser(o.mgrB),
    );
    const unlinkedDelCal = await o.query<HrTeamLeaveCalendarReadResult>(
      o.unlinked,
      'hr.team.leave_calendar.read',
      {
        startOn: rangeStart,
        endOn: rangeEnd,
        viewMode: 'two_week',
      },
    );
    expect(unlinkedDelCal.viewerCapability).toBe('l1_manager');
    // Dept B has 2 active employees (mgrB + staffB1); mgrBTrip is approved across todayVn..neighborDay ->
    // whoIsOutToday, entries, and b1Pending.teammateOverlaps MUST include mgrBTrip!
    expect(unlinkedDelCal.whoIsOutToday.map((i) => i.requestId)).toContain(mgrBTrip.requestId);
    expect(
      unlinkedDelCal.entries.find((e) => e.id === mgrBTrip.requestId && e.source === 'trip'),
    ).toBeDefined();
    const unlinkedB1Pending = unlinkedDelCal.entries.find((e) => e.id === b1Pending.requestId);
    expect(unlinkedB1Pending).toMatchObject({
      canApprove: true,
      coverageBeforePct: 50,
      coverageAfterPct: 0,
    });
    expect(unlinkedB1Pending!.teammateOverlaps.map((ov) => ov.requestId)).toContain(
      mgrBTrip.requestId,
    );
    // Unlinked Dept B delegate MUST NOT see Dept A absences/pending rows.
    expect(unlinkedDelCal.entries.find((e) => e.id === a1Pending.requestId)).toBeUndefined();

    // D. Legal-entity `le_scope` isolation: admin restricted to branch LE gets 403 on main LE
    //    and 0 entries when reading without legalEntityId.
    const branchLe = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh S44 LE Scope',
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
        teamLeaveCalendarRead.handler(
          scopedCtx as unknown as Parameters<typeof teamLeaveCalendarRead.handler>[0],
          {
            startOn: rangeStart,
            endOn: rangeEnd,
            viewMode: 'two_week',
            includePending: true,
            legalEntityId: o.legalEntityId,
          },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const scopedRes = await teamLeaveCalendarRead.handler(
        scopedCtx as unknown as Parameters<typeof teamLeaveCalendarRead.handler>[0],
        {
          startOn: rangeStart,
          endOn: rangeEnd,
          viewMode: 'two_week',
          includePending: true,
        },
      );
      expect(scopedRes.entries).toEqual([]);
      expect(scopedRes.whoIsOutToday).toEqual([]);
      expect(scopedRes.departments).toEqual([]);
      expect(scopedRes.workLocations).toEqual([]);
    });

    // ZERO SubjectVault unseals across all calendar queries!
    expect(openSpy).not.toHaveBeenCalled();
    expect(unwrapSpy).not.toHaveBeenCalled();
  }, 60_000);
});
