// SPDX-License-Identifier: AGPL-3.0-only
// Stage 29 S29-1 PostgreSQL 17 DB integration tests (#9076):
// L1 Team Manager Console (`hr.team.manager_console.read`, `hr.team.manager_console.ai_status`,
// `hr.team.manager_console.ai_audit`, and zero-PII metered Ly advisor `runHrTeamManagerCoverageAdviseWithLy`):
// - RBAC (`viewer` 403, `SystemActor` 403 on AI), non-manager `member` returns `managesTeam: false`
//   with empty arrays, unauthorized `departmentId` returns 403
// - Strict department scoping + multi-org isolation + active L1 operational delegation (including
//   cross-department member delegate under Postgres RLS, batch_decide compatibility, and revoke cleanup)
// - Self-approval blocking (`isSelfBlocked`), 14-day coverage risk strip (`D1..D14`), `hasCoverageOverlap`,
//   OT Cap Watch (>= 80% warning, > 100% exceeded), `cleanBatchEligible`, zero `SubjectVault` unseals,
//   zero `payroll_line` / salary leakage
// - Zero-PII metered Ly advisor (`off`, `used`, `refused` leak guard, `over_budget`, kill switch),
//   and zero-PII `audit_event` persistence (`outcome = 'ok'`).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, adviseTeamManagerCoverageWithLy, metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type HrApprovalsBatchDecideResult,
  type HrApprovalsInboxResult,
  type HrApprovalDelegationListResult,
  type HrApprovalDelegationView,
  type HrAttendanceCorrectionActionResult,
  type HrDepartmentWritten,
  type HrSelfLeaveSubmitResult,
  type HrSelfOvertimeSubmitResult,
  type HrSelfTripSubmitResult,
  type HrShiftAssignmentView,
  type HrShiftSwapView,
  type HrShiftTemplateSeedResult,
  type HrTeamManagerConsoleAiStatusResult,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerCoverageAdviseResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
  type SystemActor,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, teamManagerConsoleRead } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrTeamManagerConsoleAi,
  runHrTeamManagerCoverageAdviseWithLy,
  type HrTeamManagerConsoleAiPorts,
} from '../src/hr-team-manager-console-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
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

const RAW_CCCD_A1 = '079095001234';
const RAW_TAX_A1 = '8012349001';
const RAW_BHXH_A1 = '7920129001';
const RAW_BANK_A1 = '19038888999001';

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

// The month the approved overtime is seeded in: none of the months of today and of today + 8 days (the day of the warning request), so the seeded hours never share a month with a pending request (#12265).
function seedMonthFor(todayVn: string): string {
  const warningDay = addDaysIso(todayVn, 8);
  return ['03', '04', '05'].find((m) => m !== todayVn.slice(5, 7) && m !== warningDay.slice(5, 7))!;
}

suite('HR Stage 29 S29-1 L1 Team Manager Console & Ly Coverage Advisor (#9076)', () => {
  const dbName = `ludy_test_hr29_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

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
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr29',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr29.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 29');
    const mgrA = await person('mgra', 'Truong Phong Kinh Doanh');
    const mgrB = await person('mgrb', 'Truong Phong Ke Toan');
    const delegateA = await person('dela', 'Uy Quyen Noi Bo');
    const crossDelegate = await person('xdel', 'Uy Quyen Cheo Phong');
    const staffA1 = await person('a1', 'Nguyen Van An');
    const staffA2 = await person('a2', 'Tran Thi Binh');
    const staffA3 = await person('a3', 'Le Van Cuong');
    const staffB1 = await person('b1', 'Pham Thi Dung');
    const plainMember = await person('plain', 'Nhan Vien Thuong');
    const unlinkedDelegate = await person('udel', 'Uy Quyen Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem 29');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S29 Bi Mat ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'member'),
              ($1, $9, 'member'),
              ($1, $10, 'member'),
              ($1, $11, 'member'),
              ($1, $12, 'viewer')`,
      [
        orgId,
        mgrA,
        mgrB,
        delegateA,
        crossDelegate,
        staffA1,
        staffA2,
        staffA3,
        staffB1,
        plainMember,
        unlinkedDelegate,
        viewer,
      ],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actor: Actor = asUser(userId),
    ) => rt.execute<T>(command, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      owner,
      mgrA,
      mgrB,
      delegateA,
      crossDelegate,
      staffA1,
      staffA2,
      staffA3,
      staffB1,
      plainMember,
      unlinkedDelegate,
      viewer,
      exec,
      query,
    };
  }

  // From 24 to 31 December today + 8 days is in the next year, where the warning request is read (#12265): the year of the seeded hours follows the day of the request, and the seed month avoids both months.
  it('dates the seeded overtime by the year of the request across the turn of the year (#12265)', () => {
    expect(addDaysIso('2026-12-23', 8)).toBe('2026-12-31');
    expect(addDaysIso('2026-12-24', 8)).toBe('2027-01-01');
    expect(addDaysIso('2026-12-31', 8)).toBe('2027-01-08');
    expect(addDaysIso('2026-06-15', 8).slice(0, 4)).toBe('2026');
    // The seed month is the first of March, April and May that is neither the month of today nor the month of today + 8 days.
    expect(seedMonthFor('2026-12-24')).toBe('03');
    expect(seedMonthFor('2026-02-25')).toBe('04');
    expect(seedMonthFor('2026-03-20')).toBe('04');
    expect(seedMonthFor('2026-04-25')).toBe('03');
  });

  it('scopes departments/delegations, computes coverage strip/queue/OT watch with zero vault unseals, and runs zero-PII metered Ly advisor', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const todayVn = vietnamToday(new Date());
    const tomorrowVn = addDaysIso(todayVn, 1);
    const dayPlus2 = addDaysIso(todayVn, 2);
    const dayPlus4 = addDaysIso(todayVn, 4);
    const dayPlus7 = addDaysIso(todayVn, 7);
    const dayPlus8 = addDaysIso(todayVn, 8);
    const dayPlus9 = addDaysIso(todayVn, 9);
    const otYear = todayVn.slice(0, 4);
    // The cap is read in the year of the request: staffA1's pending request is on todayVn, staffA2's on dayPlus8, and from 24 to 31 December dayPlus8 is in the next year, so each one's approved hours are seeded in the year of its own request (#12265).
    const otYearA1 = todayVn.slice(0, 4);
    const otYearA2 = dayPlus8.slice(0, 4);
    const seedMonth = seedMonthFor(todayVn);

    // 1. Setup departments in org 1 and org 2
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

    const deptOther = await otherOrg.exec<HrDepartmentWritten>(
      otherOrg.owner,
      'hr.department.add',
      {
        name: 'Phong Org Khac',
        code: 'OTHER',
        payFunction: 'admin',
      },
    );
    await otherOrg.exec(otherOrg.owner, 'hr.department.set_manager', {
      departmentId: deptOther.departmentId,
      managerUserId: otherOrg.mgrA,
    });

    const addEmp = async (
      orgCtx: Awaited<ReturnType<typeof setupOrg>>,
      displayName: string,
      userId: string,
      departmentId: string,
      sealed?: boolean,
    ) => {
      const { employeeId } = await orgCtx.exec<HrWritten>(
        orgCtx.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          departmentId,
          ...(sealed
            ? {
                identityNumber: RAW_CCCD_A1,
                taxCode: RAW_TAX_A1,
                insuranceNumber: RAW_BHXH_A1,
                bankCode: 'TCB',
                accountNumber: RAW_BANK_A1,
              }
            : {}),
          employment: {
            effectiveFrom: `${Number(otYear) - 1}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: '22000000',
            payFunction: 'sales',
          },
        },
        asMfa(orgCtx.owner),
      );
      await orgCtx.exec(
        orgCtx.owner,
        'hr.payroll.employee.link_member',
        { employeeId, userId },
        asMfa(orgCtx.owner),
      );
      return employeeId!;
    };

    // Dept A active roster = 6 active employees (mgrA, delegateA, staffA1, staffA2, staffA3, plainMember)
    const empMgrA = await addEmp(o, 'Truong Phong Kinh Doanh', o.mgrA, deptA.departmentId);
    await addEmp(o, 'Uy Quyen Noi Bo', o.delegateA, deptA.departmentId);
    const empA1 = await addEmp(o, 'Nguyen Van An', o.staffA1, deptA.departmentId, true);
    const empA2 = await addEmp(o, 'Tran Thi Binh', o.staffA2, deptA.departmentId);
    await addEmp(o, 'Le Van Cuong', o.staffA3, deptA.departmentId);

    // Dept B active roster = 2 employees (crossDelegate is member in Dept B, NOT Dept A manager!)
    await addEmp(o, 'Uy Quyen Cheo Phong', o.crossDelegate, deptB.departmentId);
    await addEmp(o, 'Pham Thi Dung', o.staffB1, deptB.departmentId);

    // Non-manager plainMember linked inside Dept A
    await addEmp(o, 'Nhan Vien Thuong', o.plainMember, deptA.departmentId);
    // Dept A headcount = 6 active employees (mgrA, delegateA, staffA1, staffA2, staffA3, plainMember)

    // 2. RBAC & non-manager / viewer / cross-org refusals
    await expect(
      o.query(o.viewer, 'hr.team.manager_console.read', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.viewer, 'hr.team.manager_console.ai_status', {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.team.manager_console.ai_audit', {
        asOfDate: todayVn,
        departmentCount: 1,
        pendingCount: 0,
        highRiskDaysCount: 0,
        otCapWatchCount: 0,
        aiMode: 'off',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const systemActor: SystemActor = { type: 'system', component: 'worker' };
    await expect(
      runHrTeamManagerCoverageAdviseWithLy(
        hrTeamManagerConsoleAi(null, new DraftBudget({ perUserPerMinute: 20 })),
        {
          readConsole: (inp) =>
            o.query<HrTeamManagerConsoleResult>(o.mgrA, 'hr.team.manager_console.read', inp),
          recordAudit: (inp) => o.exec(o.mgrA, 'hr.team.manager_console.ai_audit', inp),
          readAiStatus: (inp) =>
            o.query<HrTeamManagerConsoleAiStatusResult>(
              o.mgrA,
              'hr.team.manager_console.ai_status',
              inp,
            ),
        },
        rt,
        o.orgId,
        systemActor,
        { lang: 'vi', withAi: false },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-manager, non-delegated member receives managesTeam=false and zero org data
    const plainRes = await o.query<HrTeamManagerConsoleResult>(
      o.plainMember,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(plainRes).toEqual({
      managesTeam: false,
      asOfDate: todayVn,
      departments: [],
      selectedDepartmentId: null,
      kpis: {
        pendingCount: 0,
        cleanBatchEligibleCount: 0,
        highRiskDaysCount: 0,
        watchDaysCount: 0,
        otCapWatchCount: 0,
      },
      coverageStrip: [],
      pendingQueue: [],
      otCapWatch: [],
    });

    // Unauthorized explicit departmentId (plainMember or mgrA asking for deptB or otherOrg) -> 403
    await expect(
      o.query(o.plainMember, 'hr.team.manager_console.read', {
        departmentId: deptA.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.mgrA, 'hr.team.manager_console.read', {
        departmentId: deptB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.mgrA, 'hr.team.manager_console.read', {
        departmentId: deptOther.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 3. Seed approved absences, pending requests (leave, OT, attendance, shift swap), and YTD OT hours in Dept A + noise in Dept B
    // Shift assignments for todayVn
    const seededShifts = await o.exec<HrShiftTemplateSeedResult>(
      o.owner,
      'hr.shift.template.seed_defaults',
      {},
    );
    const tplId = seededShifts.templates[0]!.id;
    // Assign mgrA on tomorrowVn and staffA1 on todayVn so todayVn attendance correction matches a
    // published shift while mgrA's shift swap avoids HR_SHIFT_SWAP_IDENTICAL_SHIFT.
    const assignMgrA = await o.exec<HrShiftAssignmentView>(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empMgrA,
      shiftTemplateId: tplId,
      workDate: tomorrowVn,
    });
    await o.exec<HrShiftAssignmentView>(o.owner, 'hr.shift.assignment.upsert', {
      employeeId: empA1,
      shiftTemplateId: tplId,
      workDate: todayVn,
    });

    // Dept B pending leave (must NEVER appear in mgrA or crossDelegate Dept A console)
    await o.exec<HrSelfLeaveSubmitResult>(o.staffB1, 'hr.self.leave.request_submit', {
      startOn: dayPlus2,
      endOn: dayPlus2,
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghi phep Dept B khong duoc ro ri',
    });

    // On dayPlus2 (D3 in strip):
    // - staffA1: APPROVED leave (1 day)
    // - plainMember: APPROVED leave (1 day)
    // - staffA3: APPROVED business trip (1 day)
    // => 3/6 absent -> 50% coverage (<= 60% -> 'risk')!
    const approveLeaveOn = async (userId: string, date: string) => {
      const req = await o.exec<HrSelfLeaveSubmitResult>(userId, 'hr.self.leave.request_submit', {
        startOn: date,
        endOn: date,
        kind: 'annual_leave',
        days: '1',
        reason: `Phep da duyet ${date}`,
      });
      await o.exec(o.mgrA, 'hr.leave_request.approve_l1', { requestId: req.requestId });
      await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: req.requestId });
    };
    await approveLeaveOn(o.staffA1, dayPlus2);
    await approveLeaveOn(o.plainMember, dayPlus2);

    const tripApproved = await o.exec<HrSelfTripSubmitResult>(
      o.staffA3,
      'hr.self.business_trip.submit',
      {
        destination: 'Ha Noi',
        purpose: 'Cong tac da duyet ngay D3',
        startOn: dayPlus2,
        endOn: dayPlus2,
      },
    );
    await o.exec(o.mgrA, 'hr.business_trip.approve_l1', { requestId: tripApproved.requestId });
    await o.exec(o.owner, 'hr.business_trip.approve_final', {
      requestId: tripApproved.requestId,
    });

    // Pending leave for staffA2 on dayPlus2 -> overlaps risk day & teammates -> hasCoverageOverlap=true, cleanBatchEligible=false
    const leaveOverlapRisk = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA2,
      'hr.self.leave.request_submit',
      {
        startOn: dayPlus2,
        endOn: dayPlus2,
        kind: 'annual_leave',
        days: '1',
        reason: 'Nghi phep trung ngay rui ro D3',
      },
    );

    // On dayPlus4 (D5 in strip):
    // - staffA1: APPROVED leave (1/6 absent -> 83%)
    // - staffA3: PENDING leave (1/6 pending -> projected 67%, approved>=1 && pending>=1 -> 'watch')!
    await approveLeaveOn(o.staffA1, dayPlus4);
    const leaveOverlapWatch = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA3,
      'hr.self.leave.request_submit',
      {
        startOn: dayPlus4,
        endOn: dayPlus4,
        kind: 'annual_leave',
        days: '1',
        reason: 'Nghi phep trung ngay watch D5',
      },
    );

    // On dayPlus7 (D8 in strip):
    // - staffA3: PENDING leave, 0 approved absences -> coverage 100%, projected 83% -> 'normal'
    // => cleanBatchEligible=true!
    const leaveClean = await o.exec<HrSelfLeaveSubmitResult>(
      o.staffA3,
      'hr.self.leave.request_submit',
      {
        startOn: dayPlus7,
        endOn: dayPlus7,
        kind: 'annual_leave',
        days: '1',
        reason: 'Nghi phep sach ngay D8',
      },
    );

    // DelegateA own pending leave on dayPlus9 (pending_l1, isolated from D8 so D8 stays 'normal')
    const leaveDelegateASelf = await o.exec<HrSelfLeaveSubmitResult>(
      o.delegateA,
      'hr.self.leave.request_submit',
      {
        startOn: dayPlus9,
        endOn: dayPlus9,
        kind: 'unpaid_leave',
        days: '1',
        reason: 'Don ca nhan cua nguoi nhan uy quyen',
      },
    );

    // Seed YTD OT hours in seedMonth (different from todayVn/dayPlus8 months):
    // - staffA1: 8 * 24h = 192h approved + 18h pending on todayVn => 210h (105% -> exceeded!)
    // - staffA2: 7 * 24h = 168h approved + 2h pending on dayPlus8 => 170h (85% -> warning!), in the year of dayPlus8 (and, when that is the next year, the same 170h in the year of todayVn, below)
    const seedApprovedOt = async (userId: string, count: number, year: string) => {
      for (let idx = 1; idx <= count; idx++) {
        const day = String(idx).padStart(2, '0');
        const ot = await o.exec<HrSelfOvertimeSubmitResult>(userId, 'hr.self.overtime.submit', {
          workDate: `${year}-${seedMonth}-${day}`,
          hours: '24',
          dayType: 'weekday',
          reason: `OT tich luy ${idx}`,
        });
        await o.exec(o.mgrA, 'hr.overtime.approve_l1', { requestId: ot.requestId });
        await o.exec(o.owner, 'hr.overtime.approve_final', { requestId: ot.requestId });
      }
    };
    await seedApprovedOt(o.staffA1, 8, otYearA1);
    await seedApprovedOt(o.staffA2, 7, otYearA2);
    // The OT Cap Watch below reads the year of asOfDate (todayVn), not the year of each request. When dayPlus8 is in the next year (24 to 31 December), staffA2 holds the same 170h in the year of todayVn too: 7 x 24h and one 2h
    // request, both approved, where the next year has 7 x 24h and the 2h pending request. In any other week this is skipped and the data is as it was (#12265).
    if (otYearA2 !== otYearA1) {
      await seedApprovedOt(o.staffA2, 7, otYearA1);
      const nearOtThisYear = await o.exec<HrSelfOvertimeSubmitResult>(o.staffA2, 'hr.self.overtime.submit', {
        workDate: `${otYearA1}-${seedMonth}-15`,
        hours: '2',
        dayType: 'weekday',
        reason: 'OT nhe tich luy nam nay',
      });
      await o.exec(o.mgrA, 'hr.overtime.approve_l1', { requestId: nearOtThisYear.requestId });
      await o.exec(o.owner, 'hr.overtime.approve_final', { requestId: nearOtThisYear.requestId });
    }

    const otExceeding = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA1,
      'hr.self.overtime.submit',
      {
        workDate: todayVn,
        hours: '18',
        dayType: 'weekday',
        reason: 'OT vuot tran nam',
      },
    );
    const otCleanWarning = await o.exec<HrSelfOvertimeSubmitResult>(
      o.staffA2,
      'hr.self.overtime.submit',
      {
        workDate: dayPlus8,
        hours: '2',
        dayType: 'weekday',
        reason: 'OT nhe duoi tran ngay',
      },
    );

    // Pending attendance correction for staffA1 on todayVn (normal coverage, has shift -> cleanBatchEligible=true)
    const corrClean = await o.exec<HrAttendanceCorrectionActionResult>(
      o.staffA1,
      'hr.self.attendance.corrections.submit',
      {
        attendanceDate: todayVn,
        kind: 'missed_checkout',
        requestedCheckOut: `${todayVn}T17:30:00+07:00`,
        reason: 'Quen cham cong ra ca',
      },
    );

    // Pending shift swap initiated by mgrA themselves -> isSelfBlocked=true for mgrA!
    const swapMgrSelf = await o.exec<HrShiftSwapView>(o.mgrA, 'hr.self.shift_swap.submit', {
      requesterAssignmentId: assignMgrA.id,
      targetEmployeeId: empA1,
      reason: 'Truong phong doi ca tu gui',
    });

    // Spy on SubjectVault.unwrap & open AFTER setup to verify strictly 0 unseals during console/AI
    const unwrapSpy = vi.spyOn(SubjectVault.prototype, 'unwrap');
    const openSpy = vi.spyOn(SubjectVault.prototype, 'open');

    // 4. Verify mgrA console read (single dept, exact coverage strip, queue items, OT watch, zero PII leakage)
    const mgrConsole = await o.query<HrTeamManagerConsoleResult>(
      o.mgrA,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    expect(mgrConsole.managesTeam).toBe(true);
    expect(mgrConsole.asOfDate).toBe(todayVn);
    expect(mgrConsole.selectedDepartmentId).toBe(deptA.departmentId);
    expect(mgrConsole.departments).toHaveLength(1);
    expect(mgrConsole.departments[0]).toMatchObject({
      id: deptA.departmentId,
      name: 'Phong Kinh Doanh',
      activeHeadcount: 6,
      viaDelegation: false,
      delegatorName: null,
    });
    expect(mgrConsole.coverageStrip).toHaveLength(14);
    expect(mgrConsole.coverageStrip.map((d) => d.dayAlias)).toEqual(
      Array.from({ length: 14 }, (_, i) => `D${i + 1}`),
    );

    const dayD3 = mgrConsole.coverageStrip[2]!;
    expect(dayD3).toMatchObject({
      date: dayPlus2,
      dayAlias: 'D3',
      activeHeadcount: 6,
      approvedAbsenceCount: 3,
      pendingLeaveCount: 1,
      coveragePct: 50,
      riskLevel: 'risk',
    });
    const dayD5 = mgrConsole.coverageStrip[4]!;
    expect(dayD5).toMatchObject({
      date: dayPlus4,
      dayAlias: 'D5',
      activeHeadcount: 6,
      approvedAbsenceCount: 1,
      pendingLeaveCount: 1,
      riskLevel: 'watch',
    });

    // Dept B item MUST NOT leak into Dept A console
    expect(JSON.stringify(mgrConsole)).not.toContain('Pham Thi Dung');
    expect(JSON.stringify(mgrConsole)).not.toContain('Phong Ke Toan');
    expect(JSON.stringify(mgrConsole)).not.toContain(RAW_CCCD_A1);
    expect(JSON.stringify(mgrConsole)).not.toContain(RAW_BANK_A1);
    expect(JSON.stringify(mgrConsole)).not.toContain('22000000');

    // Queue assertions
    const qOverlapRisk = mgrConsole.pendingQueue.find((i) => i.id === leaveOverlapRisk.requestId)!;
    expect(qOverlapRisk).toMatchObject({
      kind: 'leave_request',
      hasCoverageOverlap: true,
      isSelfBlocked: false,
      cleanBatchEligible: false,
      approvalPayload: { kind: 'leave_request', id: leaveOverlapRisk.requestId },
    });
    expect(qOverlapRisk.attentionFlags).toContain('team_overlap');

    const qOverlapWatch = mgrConsole.pendingQueue.find((i) => i.id === leaveOverlapWatch.requestId)!;
    expect(qOverlapWatch).toMatchObject({
      hasCoverageOverlap: true,
      cleanBatchEligible: false,
    });

    const qLeaveClean = mgrConsole.pendingQueue.find((i) => i.id === leaveClean.requestId)!;
    expect(qLeaveClean).toMatchObject({
      hasCoverageOverlap: false,
      isSelfBlocked: false,
      cleanBatchEligible: true,
    });

    const qOtExceed = mgrConsole.pendingQueue.find((i) => i.id === otExceeding.requestId)!;
    expect(qOtExceed).toMatchObject({
      kind: 'overtime_request',
      exceedsOtCap: true,
      cleanBatchEligible: false,
    });
    expect(qOtExceed.attentionFlags).toContain('exceeds_annual_ot_cap');

    const qOtClean = mgrConsole.pendingQueue.find((i) => i.id === otCleanWarning.requestId)!;
    expect(qOtClean).toMatchObject({
      kind: 'overtime_request',
      exceedsOtCap: false,
      hasCoverageOverlap: false,
      cleanBatchEligible: true,
    });
    expect(qOtClean.attentionFlags).toContain('near_annual_ot_cap');

    const qCorrClean = mgrConsole.pendingQueue.find((i) => i.id === corrClean.requestId)!;
    expect(qCorrClean).toMatchObject({
      kind: 'attendance_correction',
      cleanBatchEligible: true,
    });

    const qSwapSelf = mgrConsole.pendingQueue.find((i) => i.id === swapMgrSelf.id)!;
    expect(qSwapSelf).toMatchObject({
      kind: 'shift_swap',
      isSelfBlocked: true,
      cleanBatchEligible: false,
    });

    // OT Cap Watch assertions
    expect(mgrConsole.otCapWatch).toHaveLength(2);
    expect(mgrConsole.otCapWatch[0]).toMatchObject({
      employeeId: empA1,
      employeeName: 'Nguyen Van An',
      ytdHours: '210',
      annualCapHours: 200,
      utilizationPct: 105,
      status: 'exceeded',
    });
    expect(mgrConsole.otCapWatch[0]!.employeeCode).toMatch(/^NV-[0-9A-Z]{8}$/);
    expect(mgrConsole.otCapWatch[1]).toMatchObject({
      employeeId: empA2,
      employeeName: 'Tran Thi Binh',
      ytdHours: '170',
      annualCapHours: 200,
      utilizationPct: 85,
      status: 'warning',
    });

    expect(mgrConsole.kpis).toEqual({
      pendingCount: mgrConsole.pendingQueue.length,
      cleanBatchEligibleCount: mgrConsole.pendingQueue.filter((i) => i.cleanBatchEligible).length,
      highRiskDaysCount: 1,
      watchDaysCount: 1,
      otCapWatchCount: 2,
    });

    // Verify zero ctx.open / ctx.openMany invariant by invoking teamManagerConsoleRead handler directly
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.mgrA}::uuid,
        'role', 'member', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      const directRes = await teamManagerConsoleRead.handler(
        {
          trx,
          orgId: o.orgId,
          actor: asUser(o.mgrA),
          role: 'member',
          open: async () => {
            throw new Error('open MUST NOT be called in hr.team.manager_console.read');
          },
          openMany: async () => {
            throw new Error('openMany MUST NOT be called in hr.team.manager_console.read');
          },
          query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => true,
        } as unknown as Parameters<typeof teamManagerConsoleRead.handler>[0],
        { asOfDate: todayVn },
      );
      expect(directRes.managesTeam).toBe(true);
      expect(directRes.otCapWatch).toHaveLength(2);
    });

    // 5. Active L1 Delegation (cross-department member delegate + internal self-blocked delegate)
    const xDel = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.crossDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Cong tac uy quyen cho nhan su phong khac',
    });
    const inDel = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.delegateA,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Uy quyen noi bo',
    });

    // Cross-dept delegate sees ONLY Dept A (viaDelegation=true), NEVER Dept B!
    const xDelConsole = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(xDelConsole.managesTeam).toBe(true);
    expect(xDelConsole.departments).toHaveLength(1);
    expect(xDelConsole.departments[0]).toMatchObject({
      id: deptA.departmentId,
      name: 'Phong Kinh Doanh',
      viaDelegation: true,
      delegatorUserId: o.mgrA,
      delegatorName: 'Truong Phong Kinh Doanh',
    });
    expect(xDelConsole.pendingQueue.every((i) => i.viaDelegation)).toBe(true);
    expect(JSON.stringify(xDelConsole)).not.toContain('Phong Ke Toan');

    // Internal delegate sees their own leave request marked isSelfBlocked=true, cleanBatchEligible=false!
    const inDelConsole = await o.query<HrTeamManagerConsoleResult>(
      o.delegateA,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    const qInDelSelf = inDelConsole.pendingQueue.find(
      (i) => i.id === leaveDelegateASelf.requestId,
    )!;
    expect(qInDelSelf.isSelfBlocked).toBe(true);
    expect(qInDelSelf.cleanBatchEligible).toBe(false);

    // Same-dept active delegate uses approvalPayload directly with hr.approvals.batch_decide
    const batchRes = await o.exec<HrApprovalsBatchDecideResult>(
      o.delegateA,
      'hr.approvals.batch_decide',
      {
        items: [qLeaveClean.approvalPayload],
        decision: 'approve',
        note: 'Duyet nhanh qua Team Manager Console',
      },
    );
    expect(batchRes.processedCount).toBe(1);
    expect(batchRes.results[0]).toMatchObject({
      kind: 'leave_request',
      id: leaveClean.requestId,
      status: 'pending_final',
      viaDelegation: true,
    });

    // Revoke crossDelegate's delegation -> immediately returns managesTeam=false
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: xDel.id });
    const afterRevoke = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(afterRevoke.managesTeam).toBe(false);
    expect(afterRevoke.departments).toEqual([]);
    expect(afterRevoke.pendingQueue).toEqual([]);

    // Also test multi-department manager filter (`selectedDepartmentId: null` vs explicit `departmentId`)
    // Delegate Dept B to delegateA temporarily so delegateA manages both Dept A and Dept B via delegation
    const delB = await o.exec<HrApprovalDelegationView>(o.mgrB, 'hr.approvals.delegation.create', {
      delegateUserId: o.delegateA,
      startsOn: todayVn,
      endsOn: tomorrowVn,
    });
    const multiAll = await o.query<HrTeamManagerConsoleResult>(
      o.delegateA,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(multiAll.selectedDepartmentId).toBeNull();
    expect(multiAll.departments.map((d) => d.id)).toEqual(
      expect.arrayContaining([deptA.departmentId, deptB.departmentId]),
    );
    expect(multiAll.pendingQueue.some((i) => i.departmentId === deptA.departmentId)).toBe(true);
    expect(multiAll.pendingQueue.some((i) => i.departmentId === deptB.departmentId)).toBe(true);

    const multiFiltered = await o.query<HrTeamManagerConsoleResult>(
      o.delegateA,
      'hr.team.manager_console.read',
      { asOfDate: todayVn, departmentId: deptB.departmentId },
    );
    expect(multiFiltered.selectedDepartmentId).toBe(deptB.departmentId);
    expect(multiFiltered.departments).toHaveLength(2);
    expect(multiFiltered.pendingQueue.every((i) => i.departmentId === deptB.departmentId)).toBe(
      true,
    );

    await o.exec(o.mgrB, 'hr.approvals.delegation.revoke', { delegationId: delB.id });
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: inDel.id });

    // Verify unlinked member holding active L1 delegation resolves via shift_visible_employees fallback
    const uDel = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.unlinkedDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Uy quyen cho user chua lien ket nhan vien',
    });
    const unlinkedConsole = await o.query<HrTeamManagerConsoleResult>(
      o.unlinkedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(unlinkedConsole.managesTeam).toBe(true);
    expect(unlinkedConsole.departments).toHaveLength(1);
    expect(unlinkedConsole.departments[0]).toMatchObject({
      id: deptA.departmentId,
      activeHeadcount: 6,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    expect(unlinkedConsole.pendingQueue.length).toBeGreaterThanOrEqual(5);
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: uDel.id });

    // 6. Zero-PII metered Ly Coverage Advisor orchestration
    const ports: HrTeamManagerConsoleAiPorts = {
      readConsole: (inp) =>
        o.query<HrTeamManagerConsoleResult>(o.mgrA, 'hr.team.manager_console.read', inp),
      recordAudit: (inp) => o.exec(o.mgrA, 'hr.team.manager_console.ai_audit', inp),
      readAiStatus: (inp) =>
        o.query<HrTeamManagerConsoleAiStatusResult>(
          o.mgrA,
          'hr.team.manager_console.ai_status',
          inp,
        ),
    };

    // AI-off fallback
    const offRes: HrTeamManagerCoverageAdviseResult = await runHrTeamManagerCoverageAdviseWithLy(
      hrTeamManagerConsoleAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.mgrA),
      { asOfDate: todayVn, lang: 'vi', withAi: false },
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(true);
    expect(offRes.managesTeam).toBe(true);
    expect(offRes.summary).toContain(todayVn);
    expect(offRes.summary).not.toMatch(/[\u2013\u2014]/);

    // Live mocked Ly: verify prompt uses ONLY D1..D14, M1..Mk aliases & counts (ZERO PII, UUIDs, dept names, salaries)
    let capturedPromptPayload = '';
    const liveRes = await runHrTeamManagerCoverageAdviseWithLy(
      hrTeamManagerConsoleAi(
        {
          hrTeamManagerCoverageAdvise: async (promptInput, opts) => {
            capturedPromptPayload = JSON.stringify(promptInput);
            return adviseTeamManagerCoverageWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () =>
                metered('hr.team_manager_coverage_advise', async () => ({
                  output: {
                    summary: `Tính từ ${promptInput.source.asOfDate} (${promptInput.source.departmentCount} bộ phận): có ${promptInput.source.pendingCount} đơn chờ duyệt cấp 1, gồm ${promptInput.source.cleanBatchEligibleCount} đơn đủ điều kiện duyệt nhanh.`,
                    highlights: [
                      `Ngày D3 có rủi ro cao (độ phủ hiện tại 50%); nhân sự M1 đạt 105% và M2 đạt 85% trần OT.`,
                    ],
                    nextActions: [
                      `Kiểm tra ${promptInput.source.cleanBatchEligibleCount} đơn sạch và xem riêng đơn trùng ngày D3, D5.`,
                    ],
                  },
                  usage: { inputTokens: 110, outputTokens: 48 },
                })),
            });
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.mgrA),
      { asOfDate: todayVn, lang: 'vi', withAi: true },
    );
    expect(liveRes.ai).toBe('used');
    expect(unwrapSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(capturedPromptPayload).toContain('"dayAlias":"D3"');
    expect(capturedPromptPayload).toContain('"memberAlias":"M1"');
    expect(capturedPromptPayload).not.toContain('Nguyen Van An');
    expect(capturedPromptPayload).not.toContain('Tran Thi Binh');
    expect(capturedPromptPayload).not.toContain('Phong Kinh Doanh');
    expect(capturedPromptPayload).not.toContain(deptA.departmentId);
    expect(capturedPromptPayload).not.toContain(empA1);
    expect(capturedPromptPayload).not.toContain(RAW_CCCD_A1);
    expect(capturedPromptPayload).not.toContain(RAW_BANK_A1);
    expect(capturedPromptPayload).not.toContain('22000000');

    // Malicious model attempting to leak employee name or auto-approve claim -> refused
    const leakRefused = await runHrTeamManagerCoverageAdviseWithLy(
      hrTeamManagerConsoleAi(
        {
          hrTeamManagerCoverageAdvise: async (promptInput, opts) =>
            adviseTeamManagerCoverageWithLy(promptInput, {
              ...opts,
              aiEnabled: true,
              generate: async () => ({
                output: {
                  summary: 'Ludy đã tự động duyệt đơn cho Nguyen Van An từ Phong Kinh Doanh.',
                  highlights: [],
                  nextActions: [],
                },
                usage: { inputTokens: 40, outputTokens: 20 },
              }),
            }),
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.mgrA),
      { asOfDate: todayVn, lang: 'vi', withAi: true },
    );
    expect(leakRefused.ai).toBe('error');
    expect(leakRefused.summary).toBe(leakRefused.deterministicSummary);
    expect(leakRefused.summary).not.toContain('Nguyen Van An');

    // Budget exhaustion -> over_budget fallback
    const overBudget = await runHrTeamManagerCoverageAdviseWithLy(
      hrTeamManagerConsoleAi(
        {
          hrTeamManagerCoverageAdvise: async () => {
            throw new AiBudgetExhaustedError('module', '50000');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.mgrA),
      { asOfDate: todayVn, lang: 'vi', withAi: true },
    );
    expect(overBudget.ai).toBe('over_budget');
    expect(overBudget.summary).toBe(overBudget.deterministicSummary);

    // Kill switch -> aiStopped=true and AI is not invoked
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'Stage 29 test kill switch', $2)`,
      [o.orgId, o.owner],
    );
    const stoppedStatus = await o.query<HrTeamManagerConsoleAiStatusResult>(
      o.mgrA,
      'hr.team.manager_console.ai_status',
      { departmentId: deptA.departmentId },
    );
    expect(stoppedStatus.aiStopped).toBe(true);

    const killedRes = await runHrTeamManagerCoverageAdviseWithLy(
      hrTeamManagerConsoleAi(
        {
          hrTeamManagerCoverageAdvise: async () => {
            throw new Error('Model must not be called when kill switch is engaged');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.mgrA),
      { asOfDate: todayVn, lang: 'vi', withAi: true },
    );
    expect(killedRes.ai).toBe('off');
    expect(killedRes.summary).toBe(killedRes.deterministicSummary);

    // 7. Zero-PII audit_event assertion (`AND outcome = 'ok'`)
    const auditRows = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'hr.team.manager_console.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC`,
        [o.orgId],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditRows) {
      expect(row.detail.asOfDate).toBe(todayVn);
      const dStr = JSON.stringify(row.detail);
      expect(dStr).not.toContain('Nguyen Van An');
      expect(dStr).not.toContain('Phong Kinh Doanh');
      expect(dStr).not.toContain(deptA.departmentId);
      expect(dStr).not.toContain(empA1);
      expect(dStr).not.toContain(RAW_CCCD_A1);
      expect(dStr).not.toContain(RAW_BANK_A1);
    }
  }, 120_000);

  it('isolates hr_operational delegations strictly by (delegator_user_id, legal_entity_id) across legal entities (#9245)', async () => {
    const o = await setupOrg();
    const todayVn = vietnamToday(new Date());
    const tomorrowVn = addDaysIso(todayVn, 1);
    const otYear = todayVn.slice(0, 4);

    const leARes = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    const leA = leARes.rows[0]!.id;
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Entity B',
      kind: 'branch',
      taxCode: null,
      parentId: leA,
    });
    const leB = branch.id;

    // 0-department owner/admin passing explicit legalEntityId (as /hr/attendance passes activeEntityId) succeeds cleanly.
    const delOwnerZeroDepts = await o.exec<HrApprovalDelegationView>(
      o.owner,
      'hr.approvals.delegation.create',
      {
        legalEntityId: leA,
        delegateUserId: o.plainMember,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen admin khong co phong ban',
      },
    );
    expect(delOwnerZeroDepts.legalEntityId).toBe(leA);
    await o.exec(o.owner, 'hr.approvals.delegation.revoke', { delegationId: delOwnerZeroDepts.id });

    const deptEntityA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leA,
      name: 'Phong Entity A',
      code: 'ENT_A',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptEntityA.departmentId,
      managerUserId: o.mgrA,
    });

    const deptOtherA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leA,
      name: 'Phong Khac Entity A',
      code: 'OTH_A',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptOtherA.departmentId,
      managerUserId: o.mgrB,
    });

    const deptEntityB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leB,
      name: 'Phong Entity B',
      code: 'ENT_B',
      payFunction: 'admin',
    });

    const addEntityEmp = async (
      displayName: string,
      userId: string,
      departmentId: string,
      legalEntityId: string,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          departmentId,
          legalEntityId,
          employment: {
            effectiveFrom: `${Number(otYear) - 1}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: '18000000',
            payFunction: 'admin',
          },
        },
        asMfa(o.owner),
      );
      await o.exec(
        o.owner,
        'hr.payroll.employee.link_member',
        { employeeId, userId },
        asMfa(o.owner),
      );
      return employeeId!;
    };

    await addEntityEmp('Nhan Vien Entity A', o.staffA1, deptEntityA.departmentId, leA);
    await addEntityEmp('Uy Quyen Cung Phong Entity A', o.staffA2, deptEntityA.departmentId, leA);
    // Link crossDelegate in deptOtherA (leA) and plainMember in deptEntityB (leB) so
    // team_org_chart_departments sees departments across all legal entities in the org.
    await addEntityEmp('Uy Quyen Lien Ket', o.crossDelegate, deptOtherA.departmentId, leA);
    await addEntityEmp('Uy Quyen Sai Phap Nhan', o.delegateA, deptOtherA.departmentId, leA);
    const empEnded = await addEntityEmp('Nhan Vien Da Nghi', o.staffA3, deptOtherA.departmentId, leA);
    await o.exec(
      o.owner,
      'hr.payroll.employee.end',
      { employeeId: empEnded, endedOn: todayVn },
      asMfa(o.owner),
    );
    await addEntityEmp('Nhan Vien Entity B Thuong', o.plainMember, deptEntityB.departmentId, leB);
    await addEntityEmp('Nhan Vien Entity B', o.staffB1, deptEntityB.departmentId, leB);

    const leaveA = await o.exec<HrSelfLeaveSubmitResult>(o.staffA1, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Don nghi phep Entity A',
    });
    expect(leaveA.status).toBe('pending_l1');

    // Create active hr_operational delegations for mgrA strictly in Entity A before assigning
    // mgrA as manager of deptEntityB so delegation.legalEntityId is deterministically leA.
    const delA = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.crossDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Uy quyen cho Entity A',
    });
    expect(delA.legalEntityId).toBe(leA);

    const delSameDeptA = await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.staffA2,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen cung phong Entity A',
      },
    );
    expect(delSameDeptA.legalEntityId).toBe(leA);

    const delUnlinkedA = await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen khong lien ket cho Entity A',
      },
    );
    expect(delUnlinkedA.legalEntityId).toBe(leA);

    const delEndedA = await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.staffA3,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen nhan su da nghi viec cho Entity A',
      },
    );
    expect(delEndedA.legalEntityId).toBe(leA);

    // Manager M now manages both deptEntityA (leA) and deptEntityB (leB); submit leaveB after
    // manager assignment so leaveB enters pending_l1 rather than pending_final.
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptEntityB.departmentId,
      managerUserId: o.mgrA,
    });
    const leaveB = await o.exec<HrSelfLeaveSubmitResult>(o.staffB1, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Don nghi phep Entity B',
    });
    expect(leaveB.status).toBe('pending_l1');

    // 1. Linked delegate sees ONLY deptEntityA and leaveA; deptEntityB / leaveB are excluded and 403.
    const linkedConsole = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(linkedConsole.managesTeam).toBe(true);
    expect(linkedConsole.departments).toHaveLength(1);
    expect(linkedConsole.departments[0]).toMatchObject({
      id: deptEntityA.departmentId,
      legalEntityId: leA,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    expect(linkedConsole.pendingQueue.map((i) => i.id)).toEqual([leaveA.requestId]);
    const linkedSerialized = JSON.stringify(linkedConsole);
    expect(linkedSerialized).not.toContain(deptEntityB.departmentId);
    expect(linkedSerialized).not.toContain(leaveB.requestId);
    expect(linkedSerialized).not.toContain('Phong Entity B');
    expect(linkedSerialized).not.toContain('Nhan Vien Entity B');

    await expect(
      o.query(o.crossDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.crossDelegate, 'hr.team.manager_console.ai_status', {
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const linkedEntityARead = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn, departmentId: deptEntityA.departmentId },
    );
    expect(linkedEntityARead.selectedDepartmentId).toBe(deptEntityA.departmentId);
    const linkedEntityAAi = await o.query<HrTeamManagerConsoleAiStatusResult>(
      o.crossDelegate,
      'hr.team.manager_console.ai_status',
      { departmentId: deptEntityA.departmentId },
    );
    expect(linkedEntityAAi.aiStopped).toBe(false);

    // 2. Unlinked delegate (shift_visible_employees fallback) also sees ONLY deptEntityA.
    const unlinkedConsole = await o.query<HrTeamManagerConsoleResult>(
      o.unlinkedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(unlinkedConsole.managesTeam).toBe(true);
    expect(unlinkedConsole.departments).toHaveLength(1);
    expect(unlinkedConsole.departments[0]).toMatchObject({
      id: deptEntityA.departmentId,
      legalEntityId: leA,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    expect(unlinkedConsole.pendingQueue.map((i) => i.id)).toEqual([leaveA.requestId]);
    await expect(
      o.query(o.unlinkedDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.query(o.unlinkedDelegate, 'hr.team.manager_console.ai_status', {
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delUnlinkedA.id });

    // 2b. Multi-entity manager must pass legalEntityId when creating delegations; unmanaged entity
    // is rejected, while scoped creations succeed for leA and leB without cross-entity overlap errors.
    await expect(
      o.exec(o.mgrA, 'hr.approvals.delegation.create', {
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_LEGAL_ENTITY_REQUIRED', status: 422 });
    const delListMgrA = await o.query<HrApprovalDelegationListResult>(
      o.mgrA,
      'hr.approvals.delegation.list',
      {},
    );
    expect(delListMgrA.managedEntities?.map((e) => e.id)).toEqual(
      expect.arrayContaining([leA, leB]),
    );
    expect(delListMgrA.managedEntities).toHaveLength(2);
    await expect(
      o.exec(o.mgrB, 'hr.approvals.delegation.create', {
        legalEntityId: leB,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.owner, 'hr.approvals.delegation.create', {
        delegatorUserId: o.mgrB,
        legalEntityId: leB,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_ENTITY_UNMANAGED', status: 422 });

    // Two-delegation unlinked case: unlinked member holds (mgrA, leA) and (owner, leB),
    // while mgrA also manages deptEntityB in leB. SQL is_active_operational_l1_delegate must
    // reject deptEntityB in leB so unlinkedTwoDelConsole exposes ONLY deptEntityA and deptOtherB.
    const deptOtherB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leB,
      name: 'Phong Khac Entity B',
      code: 'OTH_B',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptOtherB.departmentId,
      managerUserId: o.owner,
    });
    await addEntityEmp('Chu Doanh Nghiep Entity B', o.owner, deptOtherB.departmentId, leB);
    const delUnlinkedReA = await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        legalEntityId: leA,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen unlinked Entity A',
      },
    );
    expect(delUnlinkedReA.legalEntityId).toBe(leA);
    const delOwnerB = await o.exec<HrApprovalDelegationView>(
      o.owner,
      'hr.approvals.delegation.create',
      {
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen unlinked Entity B cho owner',
      },
    );
    expect(delOwnerB.legalEntityId).toBe(leB);

    const unlinkedTwoDelConsole = await o.query<HrTeamManagerConsoleResult>(
      o.unlinkedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(unlinkedTwoDelConsole.departments.map((d) => d.id)).toEqual(
      expect.arrayContaining([deptEntityA.departmentId, deptOtherB.departmentId]),
    );
    expect(unlinkedTwoDelConsole.departments).toHaveLength(2);
    expect(unlinkedTwoDelConsole.departments.some((d) => d.id === deptEntityB.departmentId)).toBe(
      false,
    );
    expect(unlinkedTwoDelConsole.pendingQueue.map((i) => i.id)).toEqual([leaveA.requestId]);
    await expect(
      o.query(o.unlinkedDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Same-entity two-delegator unlinked case: unlinked member holds (mgrA, leB) and (owner, leB).
    // Each department in leB must retain its own exact delegatorUserId and department name.
    const delUnlinkedMgrB = await o.exec<HrApprovalDelegationView>(
      o.mgrA,
      'hr.approvals.delegation.create',
      {
        legalEntityId: leB,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
        note: 'Uy quyen unlinked Entity B cho mgrA',
      },
    );
    expect(delUnlinkedMgrB.legalEntityId).toBe(leB);
    const sameEntityTwoDelConsole = await o.query<HrTeamManagerConsoleResult>(
      o.unlinkedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(sameEntityTwoDelConsole.departments).toHaveLength(3);
    expect(
      sameEntityTwoDelConsole.departments.find((d) => d.id === deptEntityB.departmentId),
    ).toMatchObject({
      name: 'Phong Entity B',
      legalEntityId: leB,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    expect(
      sameEntityTwoDelConsole.departments.find((d) => d.id === deptOtherB.departmentId),
    ).toMatchObject({
      name: 'Phong Khac Entity B',
      legalEntityId: leB,
      viaDelegation: true,
      delegatorUserId: o.owner,
    });

    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delUnlinkedReA.id });
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delUnlinkedMgrB.id });
    await o.exec(o.owner, 'hr.approvals.delegation.revoke', { delegationId: delOwnerB.id });

    // Ended employee (directDepts returns deptOtherA via is_self_department while has_team_visibility
    // is false) still accesses delegated deptEntityA via fallback and stays blocked from deptEntityB.
    const endedConsole = await o.query<HrTeamManagerConsoleResult>(
      o.staffA3,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(endedConsole.managesTeam).toBe(true);
    expect(endedConsole.departments).toHaveLength(1);
    expect(endedConsole.departments[0]).toMatchObject({
      id: deptEntityA.departmentId,
      legalEntityId: leA,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    await expect(
      o.query(o.staffA3, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delEndedA.id });

    // Same-dept Entity A delegate sees ONLY deptEntityA (console + approvals inbox), cannot approve
    // Entity B's leaveB via approve_l1 or batch_decide (RLS returns HR_LEAVE_REQUEST_NOT_FOUND 404), and approves leaveA.
    const sameDeptConsole = await o.query<HrTeamManagerConsoleResult>(
      o.staffA2,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(sameDeptConsole.departments).toHaveLength(1);
    expect(sameDeptConsole.departments[0]?.id).toBe(deptEntityA.departmentId);
    expect(sameDeptConsole.pendingQueue.map((i) => i.id)).toEqual([leaveA.requestId]);
    await expect(
      o.query(o.staffA2, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const inboxA = await o.query<HrApprovalsInboxResult>(o.staffA2, 'hr.approvals.inbox', {});
    expect(inboxA.items.map((i) => i.id)).toEqual([leaveA.requestId]);
    expect(inboxA.items[0]).toMatchObject({
      legalEntityId: leA,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
      canCallerApprove: true,
    });
    await expect(
      o.exec(o.staffA2, 'hr.leave_request.approve_l1', { requestId: leaveB.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });
    await expect(
      o.exec(o.staffA2, 'hr.approvals.batch_decide', {
        items: [{ kind: 'leave_request', id: leaveB.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });
    await expect(
      o.exec(o.crossDelegate, 'hr.leave_request.approve_l1', { requestId: leaveB.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });
    await expect(
      o.exec(o.crossDelegate, 'hr.approvals.batch_decide', {
        items: [{ kind: 'leave_request', id: leaveB.requestId }],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });

    const batchA = await o.exec<HrApprovalsBatchDecideResult>(
      o.staffA2,
      'hr.approvals.batch_decide',
      {
        items: [sameDeptConsole.pendingQueue[0]!.approvalPayload],
        decision: 'approve',
        note: 'Duyet don thuoc Entity A duoc uy quyen',
      },
    );
    expect(batchA.processedCount).toBe(1);
    expect(batchA.results[0]).toMatchObject({
      kind: 'leave_request',
      id: leaveA.requestId,
      status: 'pending_final',
      viaDelegation: true,
    });
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delSameDeptA.id });

    // 3. Entity-mismatched delegation (mgrB manages deptOtherA in leA, delegation is in leB) grants zero access,
    // including when the delegate is linked in leB (must never trigger the unlinked fallback via v_linked).
    await adminPool.query(
      `INSERT INTO ludy_hr.approval_delegation (
         org_id, legal_entity_id, delegator_user_id, delegate_user_id,
         starts_on, ends_on, scope, status, created_by
       )
       VALUES ($1, $2, $3, $4, $5::date, $6::date, 'hr_operational', 'active', $7),
              ($1, $2, $3, $8, $5::date, $6::date, 'hr_operational', 'active', $7)`,
      [o.orgId, leB, o.mgrB, o.delegateA, todayVn, tomorrowVn, o.owner, o.plainMember],
    );
    const mismatchConsole = await o.query<HrTeamManagerConsoleResult>(
      o.delegateA,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(mismatchConsole.managesTeam).toBe(false);
    expect(mismatchConsole.departments).toEqual([]);
    expect(mismatchConsole.pendingQueue).toEqual([]);
    const linkedEntityBMismatchConsole = await o.query<HrTeamManagerConsoleResult>(
      o.plainMember,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(linkedEntityBMismatchConsole.managesTeam).toBe(false);
    expect(linkedEntityBMismatchConsole.departments).toEqual([]);
    expect(linkedEntityBMismatchConsole.pendingQueue).toEqual([]);
    await expect(
      o.query(o.delegateA, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptOtherA.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.delegateA, 'hr.team.manager_console.ai_audit', {
        asOfDate: todayVn,
        departmentCount: 1,
        pendingCount: 0,
        highRiskDaysCount: 0,
        otCapWatchCount: 0,
        aiMode: 'off',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Dual-entity delegations from the same delegator (leA + leB) created through
    // hr.approvals.delegation.create stay distinct in delegationByScope and enforce per-entity overlap.
    const delB = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      legalEntityId: leB,
      delegateUserId: o.crossDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Uy quyen cho Entity B',
    });
    expect(delB.legalEntityId).toBe(leB);
    await expect(
      o.exec(o.mgrA, 'hr.approvals.delegation.create', {
        legalEntityId: leB,
        delegateUserId: o.crossDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_OVERLAP', status: 409 });
    const dualConsole = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(dualConsole.departments.map((d) => d.id)).toEqual(
      expect.arrayContaining([deptEntityA.departmentId, deptEntityB.departmentId]),
    );
    expect(dualConsole.departments).toHaveLength(2);
    expect(dualConsole.pendingQueue.map((i) => i.id)).toEqual([leaveB.requestId]);

    // Cross-department dual-entity delegate can now approve leaveB in Entity B via batch_decide.
    const batchDualB = await o.exec<HrApprovalsBatchDecideResult>(
      o.crossDelegate,
      'hr.approvals.batch_decide',
      {
        items: [{ kind: 'leave_request', id: leaveB.requestId }],
        decision: 'approve',
        note: 'Duyet don Entity B sau khi duoc uy quyen Entity B',
      },
    );
    expect(batchDualB.processedCount).toBe(1);
    expect(batchDualB.results[0]).toMatchObject({
      kind: 'leave_request',
      id: leaveB.requestId,
      status: 'pending_final',
      viaDelegation: true,
    });

    // Revoking leA delegation immediately removes deptEntityA while preserving deptEntityB.
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delA.id });
    const afterRevokeAConsole = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(afterRevokeAConsole.departments).toHaveLength(1);
    expect(afterRevokeAConsole.departments[0]).toMatchObject({
      id: deptEntityB.departmentId,
      legalEntityId: leB,
      viaDelegation: true,
      delegatorUserId: o.mgrA,
    });
    await expect(
      o.query(o.crossDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityA.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  }, 120_000);
});
