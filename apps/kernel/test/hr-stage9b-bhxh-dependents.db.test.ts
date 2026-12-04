// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 9B DB integration, RLS, MFA, PDPL erasure & org_purge tests (#6010) on PostgreSQL 17:
// 1. Self-service BHXH sickness & maternity leave requests (hospitalDischargeOn, bhxhCertificateNo) -> L1 -> Final approve ->
//    leave ledger + open draft payroll_run sync + draft 01B-HSB declaration export (MFA step-up required, decimal.js benefit calc).
// 2. Self-service dependent registration (ludy_hr.dependent_request) with sealed national_id & tax_code -> cancel -> submit ->
//    admin verification & commit to ludy_hr.payroll_dependent -> self-approval guard -> draft 20-DK-TH-TCT export.
// 3. hr.today child dependent age-18 monitoring (turning 18 within 30 days warn, turned 18 block) & pending dependent proposal.
// 4. Ly pre-export check (hr.payroll.labor_check.read + checkLaborReadiness) for 01bhsb & 20dkthtct (AI off & P1 pseudonymized AI).
// 5. Direct SQL DELETE refusal (42501), le_scope & cross-tenant isolation, PDPL employee.erase scrubbing, and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  vietnamToday,
  type HrDeclarationDocument,
  type HrDepartmentWritten,
  type HrDependentRequestActionResult,
  type HrDependentRequestApproveResult,
  type HrDependentRequestView,
  type HrEmployee,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfDependentSubmitResult,
  type HrSelfDependentsState,
  type HrSelfLeaveSubmitResult,
  type HrWritten,
  type TodayItem,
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
import { checkLaborReadiness } from '../src/labor-coworker-ai.ts';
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

function addDaysIso(iso: string, deltaDays: number): string {
  const dt = new Date(Date.parse(`${iso}T00:00:00Z`) + deltaDays * 86_400_000);
  return dt.toISOString().slice(0, 10);
}

function birthDateTurning18In(todayIso: string, deltaDays: number): string {
  const target = addDaysIso(todayIso, deltaDays);
  const [yearStr, mm, dd] = target.split('-') as [string, string, string];
  const birthYear = Number(yearStr) - 18;
  // Avoid Feb 29 leap edge when target year is not leap.
  const safeDay = mm === '02' && dd === '29' ? '28' : dd;
  return `${String(birthYear).padStart(4, '0')}-${mm}-${safeDay}`;
}

suite('HR Stage 9B BHXH claims, self-service dependents, age-18 alerts & Ly check (#6010)', () => {
  const dbName = `ludy_test_hr9b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      upsertIdentity(db, { issuer: 'hr9b', subject: `${role}-${tag}`, email: `${role}-${tag}@hr9b.test`, name });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const managerL1 = await person('mgr', 'Trưởng Phòng Kỹ Thuật');
    const staff1 = await person('s1', 'Nguyễn Thị Lan');
    const staff2 = await person('s2', 'Trần Văn Bình');
    const outsider = await person('outsider', 'Nhân Viên Khác Phòng');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 9B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'viewer')`,
      [orgId, admin, managerL1, staff1, staff2, outsider, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    const deptA = (
      await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
        name: 'Phòng Kỹ thuật',
        code: 'ENG',
      })
    ).departmentId;
    await exec(owner, 'hr.department.set_manager', { departmentId: deptA, managerUserId: managerL1 });

    const addStaff = async (
      name: string,
      userId: string,
      departmentId: string | null,
      opts?: { baseWage?: string; insuranceNumber?: string; identityNumber?: string; taxCode?: string },
    ) => {
      const empId = (
        await exec<HrWritten>(
          owner,
          'hr.payroll.employee.add',
          {
            displayName: name,
            birthDate: '1993-04-12',
            ...(opts?.identityNumber ? { identityNumber: opts.identityNumber } : {}),
            ...(opts?.taxCode ? { taxCode: opts.taxCode } : {}),
            ...(opts?.insuranceNumber ? { insuranceNumber: opts.insuranceNumber } : {}),
            employment: {
              effectiveFrom: '2024-01-01',
              contractType: 'indefinite',
              region: 'I',
              payBasis: 'monthly',
              baseWage: opts?.baseWage ?? '12000000',
            },
          },
          asMfa(owner),
        )
      ).employeeId as string;
      if (departmentId) {
        await exec(owner, 'hr.payroll.employee.edit', { employeeId: empId, departmentId }, asMfa(owner));
      }
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empId, userId }, asMfa(owner));
      return empId;
    };

    const emp1 = await addStaff('Nguyễn Thị Lan', staff1, deptA, {
      baseWage: '12000000',
      identityNumber: '999093000001',
      taxCode: '1111111111',
      insuranceNumber: '9912345678',
    });
    const emp2 = await addStaff('Trần Văn Bình', staff2, deptA, {
      baseWage: '15000000',
      identityNumber: '999093000002',
      // Deliberately omit insuranceNumber & taxCode so Ly & 01B-HSB / 20-DK-TH-TCT flag them cleanly.
    });
    const empAdmin = await addStaff('Quản Trị Nhân Sự', admin, null, {
      baseWage: '20000000',
      identityNumber: '999093000003',
    });

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    return {
      orgId,
      defaultLeId,
      owner,
      admin,
      managerL1,
      staff1,
      staff2,
      outsider,
      viewer,
      emp1,
      emp2,
      empAdmin,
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

  it('runs end-to-end Stage 9B BHXH 01B-HSB, dependent_request 20-DK-TH-TCT, age-18 alerts, Ly check, PDPL erase & org_purge', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();
    const today = vietnamToday();
    const claimMonth = '2027-04';

    // =========================================================================
    // 1. BHXH Sickness & Maternity Claims -> Draft Payroll Sync -> 01B-HSB
    // =========================================================================
    // Open a draft payroll run for 2027-04 first so leave approval sync recalculates the draft run.
    await o1.exec<HrRunWritten>(o1.owner, 'hr.payroll.run.open', { month: claimMonth });

    const sickSub = await o1.exec<HrSelfLeaveSubmitResult>(o1.staff1, 'hr.self.leave.request_submit', {
      startOn: '2027-04-05',
      endOn: '2027-04-08',
      kind: 'sickness_bhxh',
      days: '4',
      hospitalDischargeOn: '2027-04-08',
      bhxhCertificateNo: '001234/C65-HD',
      reason: 'Nằm viện điều trị',
    });
    expect(sickSub.status).toBe('pending_l1');

    // Manager L1 approves L1, then Admin grants final approval -> syncs payroll_leave_entry & draft run.
    await o1.exec(o1.managerL1, 'hr.leave_request.approve_l1', { requestId: sickSub.requestId });
    await o1.exec(o1.admin, 'hr.leave_request.approve_final', { requestId: sickSub.requestId });

    // Second BHXH claim (maternity without discharge date or insurance number -> flagged by Ly & 01B-HSB).
    const matSub = await o1.exec<HrSelfLeaveSubmitResult>(o1.staff2, 'hr.self.leave.request_submit', {
      startOn: '2027-04-10',
      endOn: '2027-04-15',
      kind: 'maternity_bhxh',
      days: '6',
    });
    await o1.exec(o1.admin, 'hr.leave_request.approve_final', { requestId: matSub.requestId });

    // Pending manual BHXH ledger entry for another employee must NOT be silently auto-approved alongside a leave request.
    await o1.exec(o1.owner, 'hr.payroll.leave.set', {
      employeeId: o1.empAdmin,
      month: claimMonth,
      kind: 'sickness_bhxh',
      days: '5',
      approved: false,
    });
    const pendingConflictReq = await o1.exec<HrSelfLeaveSubmitResult>(o1.admin, 'hr.self.leave.request_submit', {
      startOn: '2027-04-20',
      endOn: '2027-04-21',
      kind: 'sickness_bhxh',
      days: '2',
    });
    await expect(
      o1.exec(o1.owner, 'hr.leave_request.approve_final', { requestId: pendingConflictReq.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_INVALID_STATE' });

    // Pending manual annual_leave entry must also block leave_request.approve_final (neither auto-approved nor clobbered).
    await o1.exec(o1.owner, 'hr.payroll.leave.set', {
      employeeId: o1.empAdmin,
      month: claimMonth,
      kind: 'annual_leave',
      days: '1',
      approved: false,
    });
    const pendingAnnualConflictReq = await o1.exec<HrSelfLeaveSubmitResult>(o1.admin, 'hr.self.leave.request_submit', {
      startOn: '2027-04-22',
      endOn: '2027-04-22',
      kind: 'annual_leave',
      days: '1',
    });
    await expect(
      o1.exec(o1.owner, 'hr.leave_request.approve_final', { requestId: pendingAnnualConflictReq.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_INVALID_STATE' });

    // Confirm payroll_leave_entry recorded approved sickness_bhxh=4 and maternity_bhxh=6 rows.
    const ledger = await adminPool.query<{ employee_id: string; kind: string; days: string; approved: boolean }>(
      `SELECT employee_id, kind, days::text, approved
       FROM ludy_hr.payroll_leave_entry
       WHERE org_id = $1 AND month = $2 AND employee_id IN ($3, $4)
         AND kind IN ('sickness_bhxh', 'maternity_bhxh')
         AND approved = true
       ORDER BY employee_id`,
      [o1.orgId, claimMonth, o1.emp1, o1.emp2],
    );
    expect(ledger.rows.length).toBe(2);

    // 01B-HSB requires MFA step-up.
    await expect(
      o1.query(o1.owner, 'hr.payroll.declaration.get', { kind: '01bhsb', period: claimMonth }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const doc01b = await o1.query<HrDeclarationDocument>(
      o1.owner,
      'hr.payroll.declaration.get',
      { kind: '01bhsb', period: claimMonth },
      asMfa(o1.owner),
    );
    expect(doc01b.kind).toBe('01bhsb');
    expect(doc01b.draft).toContain('BẢN NHÁP');
    expect(doc01b.sheets[0]?.rows.length).toBe(2);
    // staff1 sickness: 75% * (12,000,000 / 24) * 4 = 1500000.00; staff2 maternity: 100% * (15,000,000 / 30) * 6 = 3000000.00
    const rowStaff1 = doc01b.sheets[0]?.rows.find((r) => r.name === 'Nguyễn Thị Lan');
    const rowStaff2 = doc01b.sheets[0]?.rows.find((r) => r.name === 'Trần Văn Bình');
    expect(rowStaff1?.insuranceNumber).toBe('9912345678');
    expect(rowStaff1?.hospitalDischargeOn).toBe('2027-04-08');
    expect(rowStaff1?.certificateNo).toBe('001234/C65-HD');
    expect(rowStaff1?.estimatedBenefit).toBe('1500000.00');
    expect(rowStaff2?.estimatedBenefit).toBe('3000000.00');

    // Verify 01bhsb export audit command succeeds with digit-prefixed kind.
    await o1.exec(o1.owner, 'hr.payroll.declaration.export', {
      kind: '01bhsb',
      period: claimMonth,
      rows: 2,
      months: [],
      via: 'xlsx',
    });

    // Cross-month 01B-HSB regression check: a leave request spanning 2027-02-26..2027-03-02 (raw days=5)
    // linked to a 2027-02 payroll_leave_entry (days=5) must emit 3 days in 2027-02 and 2 days in 2027-03
    // with zero phantom ledger fallback rows.
    const crossMonthEntry = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.payroll_leave_entry (org_id, legal_entity_id, employee_id, month, kind, days, approved)
       VALUES ($1, $2, $3, '2027-02', 'sickness_bhxh', 5, true)
       RETURNING id`,
      [o1.orgId, o1.defaultLeId, o1.emp1],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, payroll_leave_entry_id, hospital_discharge_on, bhxh_certificate_no)
       VALUES ($1, $2, $3, '2027-02', '2027-02-26', '2027-03-02', 'sickness_bhxh', 5, 'approved', $4, '2027-03-02', '998877/C65-HD')`,
      [o1.orgId, o1.defaultLeId, o1.emp1, crossMonthEntry.rows[0]!.id],
    );
    const feb01b = await o1.query<HrDeclarationDocument>(
      o1.owner,
      'hr.payroll.declaration.get',
      { kind: '01bhsb', period: '2027-02' },
      asMfa(o1.owner),
    );
    expect(feb01b.sheets[0]?.rows.length).toBe(1);
    expect(feb01b.sheets[0]?.rows[0]).toMatchObject({
      name: 'Nguyễn Thị Lan',
      days: '3',
      certificateNo: '998877/C65-HD',
    });
    expect(String(feb01b.sheets[0]?.rows[0]?.note ?? '')).not.toContain('Nhập từ bảng công/nghỉ phép');
    const mar01b = await o1.query<HrDeclarationDocument>(
      o1.owner,
      'hr.payroll.declaration.get',
      { kind: '01bhsb', period: '2027-03' },
      asMfa(o1.owner),
    );
    expect(mar01b.sheets[0]?.rows.length).toBe(1);
    expect(mar01b.sheets[0]?.rows[0]).toMatchObject({
      name: 'Nguyễn Thị Lan',
      days: '2',
      certificateNo: '998877/C65-HD',
    });
    expect(String(mar01b.sheets[0]?.rows[0]?.note ?? '')).not.toContain('Nhập từ bảng công/nghỉ phép');

    // =========================================================================
    // 2. Self-Service Dependent Request + Sealed PII + Approval + 20-DK-TH-TCT
    // =========================================================================
    // Test cancel flow first.
    const depCancelDraft = await o1.exec<HrSelfDependentSubmitResult>(o1.staff1, 'hr.self.dependents.submit', {
      fullName: 'Bé Nháp',
      relationship: 'child',
      registeredOn: today,
      identityNumber: '999320000001',
    });
    expect(depCancelDraft.status).toBe('pending');
    await o1.exec<HrDependentRequestActionResult>(o1.staff1, 'hr.self.dependents.cancel', {
      requestId: depCancelDraft.requestId,
    });

    // Submit child turning 18 in 10 days (for hr.today warning).
    const dobTurning18 = birthDateTurning18In(today, 10);
    const depReq1 = await o1.exec<HrSelfDependentSubmitResult>(o1.staff1, 'hr.self.dependents.submit', {
      fullName: 'Nguyễn Minh An',
      relationship: 'child',
      birthDate: dobTurning18,
      registeredOn: '2025-01-01',
      identityNumber: '999209000001',
      taxCode: '1234567890',
      note: 'Giấy khai sinh số 12',
    });

    // Submit child turning 18 TODAY (daysRemaining === 0 -> block alert in hr.today matching childAge18Status).
    const dobTurned18 = birthDateTurning18In(today, 0);
    const depReq2 = await o1.exec<HrSelfDependentSubmitResult>(o1.staff2, 'hr.self.dependents.submit', {
      fullName: 'Trần Gia Bảo',
      relationship: 'child',
      birthDate: dobTurned18,
      registeredOn: '2025-01-01',
    });

    // Self-service admin employee submits dependent -> admin CANNOT self-approve!
    const depSelfAdmin = await o1.exec<HrSelfDependentSubmitResult>(o1.admin, 'hr.self.dependents.submit', {
      fullName: 'Mẹ Của Admin',
      relationship: 'parent',
      birthDate: '1960-05-01',
      registeredOn: '2026-01-01',
    });
    await expect(
      o1.exec(o1.admin, 'hr.dependent_request.approve', { requestId: depSelfAdmin.requestId }),
    ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_SELF_APPROVAL' });

    // Owner checks pending proposal in hr.today BEFORE approval.
    const todayBefore = await o1.query<TodayItem[]>(o1.owner, 'hr.today', {});
    expect(todayBefore.find((i) => i.id === 'dependent-approvals')?.count).toBe(3);

    // Owner approves depReq1 and depReq2, rejects depSelfAdmin.
    const approvedDep1 = await o1.exec<HrDependentRequestApproveResult>(o1.owner, 'hr.dependent_request.approve', {
      requestId: depReq1.requestId,
      note: 'Đã đối chiếu bản chính',
    });
    expect(approvedDep1.status).toBe('approved');
    expect(approvedDep1.dependentId).toBeTruthy();

    await o1.exec<HrDependentRequestApproveResult>(o1.owner, 'hr.dependent_request.approve', {
      requestId: depReq2.requestId,
    });
    await o1.exec<HrDependentRequestActionResult>(o1.owner, 'hr.dependent_request.reject', {
      requestId: depSelfAdmin.requestId,
      note: 'Thiếu giấy xác nhận',
    });

    // Verify self view shows registered dependents with sealed presence flags.
    const selfDeps = await o1.query<HrSelfDependentsState>(o1.staff1, 'hr.self.dependents.get', {});
    expect(selfDeps.dependents.length).toBe(1);
    expect(selfDeps.dependents[0]?.hasIdentityNumber).toBe(true);
    expect(selfDeps.dependents[0]?.hasTaxCode).toBe(true);

    // Verify viewer/outsider cannot access manager dependent_request list or payroll_employee.get.
    await expect(o1.query(o1.viewer, 'hr.dependent_request.list', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(o1.query(o1.outsider, 'hr.dependent_request.list', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Export 20-DK-TH-TCT (opens sealed tax codes and identity numbers for both employees and dependents).
    const declYear = today.slice(0, 4);
    const doc20 = await o1.query<HrDeclarationDocument>(
      o1.owner,
      'hr.payroll.declaration.get',
      { kind: '20dkthtct', period: declYear },
      asMfa(o1.owner),
    );
    expect(doc20.kind).toBe('20dkthtct');
    expect(doc20.draft).toContain('BẢN NHÁP');
    expect(doc20.sheets[0]?.rows.length).toBe(2);
    const depRowAn = doc20.sheets[0]?.rows.find((r) => r.dependentName === 'Nguyễn Minh An');
    expect(depRowAn?.taxCode).toBe('1234567890');
    expect(depRowAn?.identityNumber).toBe('999209000001');
    expect(depRowAn?.employeeTaxCode).toBe('1111111111');

    // =========================================================================
    // 3. hr.today Age-18 Monitoring
    // =========================================================================
    const todayAfter = await o1.query<TodayItem[]>(o1.owner, 'hr.today', {});
    expect(todayAfter.find((i) => i.id === 'dependents-turning-18')).toMatchObject({
      severity: 'warn',
      count: 1,
    });
    expect(todayAfter.find((i) => i.id === 'dependents-turned-18')).toMatchObject({
      severity: 'block',
      count: 1,
    });

    // =========================================================================
    // 4. Ly Pre-Export Compliance Check for 01bhsb and 20dkthtct
    // =========================================================================
    const lyOff01b = await checkLaborReadiness(
      { reader: null, budget: new DraftBudget() },
      {
        read: (ask) => o1.query(o1.owner, 'hr.payroll.labor_check.read', ask),
        record: (kind, checked) => o1.exec(o1.owner, 'hr.payroll.labor_check.audit', { kind, checked }),
      },
      o1.orgId,
      o1.owner,
      { kind: '01bhsb', period: claimMonth, lang: 'vi' },
    );
    expect(lyOff01b.counts.checked).toBe(2);
    expect(lyOff01b.counts.employeesMissingInsuranceNumber).toBe(1);
    expect(lyOff01b.counts.missingHospitalDischargeDates).toBe(1);

    let capturedPrompt20 = '';
    const lyAi20 = await checkLaborReadiness(
      {
        reader: {
          laborCheck: async (input, opts) => {
            const { reviewLaborCompliance } = await import('@ludy/agent');
            return reviewLaborCompliance(input, {
              ...opts,
              random: () => 0,
              generate: async ({ prompt }) => {
                capturedPrompt20 = prompt;
                return {
                  output: {
                    summary: 'Cần bổ sung mã số thuế người phụ thuộc trước khi xuất.',
                    notes: [{ id: 'N1', sentence: 'E1 thiếu mã số thuế người phụ thuộc.' }],
                  },
                };
              },
            });
          },
        },
        budget: new DraftBudget(),
      },
      {
        read: (ask) => o1.query(o1.owner, 'hr.payroll.labor_check.read', ask),
        record: (kind, checked) => o1.exec(o1.owner, 'hr.payroll.labor_check.audit', { kind, checked }),
      },
      o1.orgId,
      o1.owner,
      { kind: '20dkthtct', period: declYear, lang: 'vi' },
    );
    expect(lyAi20.counts.checked).toBe(2);
    expect(lyAi20.counts.dependentsMissingTaxCode).toBe(1);
    // P1 pseudonymization: neither employee name nor dependent name leaks into the AI prompt.
    expect(capturedPrompt20).not.toContain('Trần Văn Bình');
    expect(capturedPrompt20).not.toContain('Trần Gia Bảo');
    expect(capturedPrompt20).not.toContain('Nguyễn Minh An');
    expect(lyAi20.ai).toEqual({ ok: true, reason: 'ok' });

    // =========================================================================
    // 5. Cross-Tenant & le_scope Isolation, Direct SQL DELETE Refusal, PDPL Erase & org_purge
    // =========================================================================
    const crossList = await o2.query<HrDependentRequestView[]>(o2.owner, 'hr.dependent_request.list', {});
    expect(crossList.length).toBe(0);

    // Branch-scoped member (le_scope = [branchLeId]) linked to a branch employee cannot see or cancel HQ dependent_request.
    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2)
         RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;
    const branchEmpId = (
      await o1.exec<HrWritten>(
        o1.owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Nhân Viên Đà Nẵng',
          legalEntityId: branchLeId,
          birthDate: '1994-06-15',
          employment: {
            effectiveFrom: '2025-01-01',
            contractType: 'indefinite',
            region: 'II',
            payBasis: 'monthly',
            baseWage: '10000000',
          },
        },
        asMfa(o1.owner),
      )
    ).employeeId as string;
    await o1.exec(o1.owner, 'hr.payroll.employee.link_member', { employeeId: branchEmpId, userId: o1.outsider }, asMfa(o1.owner));
    const depReqLeScope = await o1.exec<HrSelfDependentSubmitResult>(o1.staff1, 'hr.self.dependents.submit', {
      fullName: 'Nguyễn Văn Ngoại Scope',
      relationship: 'parent',
      birthDate: '1958-08-15',
      registeredOn: '2026-01-01',
    });
    await o1.exec(
      o1.owner,
      'kernel.member.role.assign',
      { userId: o1.outsider, roleKey: 'external_accountant', legalEntityId: branchLeId },
      asMfa(o1.owner),
    );
    const branchScopedSelf = await o1.query<HrSelfDependentsState>(o1.outsider, 'hr.self.dependents.get', {});
    expect(branchScopedSelf.employeeId).toBe(branchEmpId);
    expect(branchScopedSelf.requests.length).toBe(0);
    await expect(
      o1.exec(o1.outsider, 'hr.self.dependents.cancel', { requestId: depReqLeScope.requestId }),
    ).rejects.toMatchObject({ code: 'HR_DEPENDENT_REQUEST_NOT_FOUND' });

    const leScopeSql = await appPool.connect();
    try {
      await leScopeSql.query('BEGIN');
      await enterUser(leScopeSql, o1.outsider, o1.orgId);
      const visible = await leScopeSql.query<{ id: string }>(
        `SELECT id FROM ludy_hr.dependent_request WHERE org_id = $1 AND id = $2`,
        [o1.orgId, depReqLeScope.requestId],
      );
      expect(visible.rows.length).toBe(0);
      await leScopeSql.query('ROLLBACK');
    } finally {
      leScopeSql.release();
    }

    // Direct SQL DELETE on dependent_request fails with insufficient_privilege (42501).
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o1.owner, o1.orgId);
      await expect(
        c.query(`DELETE FROM ludy_hr.dependent_request WHERE id = $1`, [depReq1.requestId]),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }

    // Prepare emp1 as ended + past 10-year retention window before calling PDPL employee.erase.
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET status = 'ended',
                ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, o1.emp1],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }

    // PDPL employee erasure clears dependent_request PII, payroll_dependent sealed/birthDate, and leave_request BHXH metadata.
    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.emp1 }, asMfa(o1.owner));
    const emp1After = await o1.query<HrEmployee>(o1.owner, 'hr.payroll.employee.get', { employeeId: o1.emp1 }, asMfa(o1.owner));
    expect(emp1After.erased).toBe(true);
    expect(emp1After.dependents[0]?.displayName).toBe(HR_ERASED_NAME);
    expect(emp1After.dependents[0]?.birthDate).toBeNull();
    expect(emp1After.dependents[0]?.hasIdentityNumber).toBe(false);
    expect(emp1After.dependents[0]?.hasTaxCode).toBe(false);

    const reqRowsAfterErase = await adminPool.query<{
      full_name: string;
      birth_date: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
    }>(
      `SELECT full_name, birth_date::text, national_id_sealed, tax_code_sealed
       FROM ludy_hr.dependent_request WHERE org_id = $1 AND employee_id = $2`,
      [o1.orgId, o1.emp1],
    );
    expect(reqRowsAfterErase.rows.every((r) => r.full_name === HR_ERASED_NAME && r.birth_date === null && r.national_id_sealed === null && r.tax_code_sealed === null)).toBe(true);

    const leaveAfterErase = await adminPool.query<{
      hospital_discharge_on: string | null;
      bhxh_certificate_no: string | null;
    }>(
      `SELECT hospital_discharge_on::text, bhxh_certificate_no FROM ludy_hr.leave_request WHERE org_id = $1 AND id = $2`,
      [o1.orgId, sickSub.requestId],
    );
    expect(leaveAfterErase.rows[0]).toEqual({ hospital_discharge_on: null, bhxh_certificate_no: null });

    // Prepare org offboarding + export audit trail before calling org_purge.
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

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 9B cleanup' });
    expect(purged.kind).toBe('purged');
    const leftCount = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.dependent_request WHERE org_id = $1`,
      [o1.orgId],
    );
    expect(Number(leftCount.rows[0]?.c)).toBe(0);
  }, 60_000);

  it('preserves manual BHXH overrides and resets cleared ledger BHXH fields during leave_request.approve_final draft sync (#6273)', async () => {
    const o = await setupOrg();
    const month = '2027-05';

    // Open a draft payroll run for 2027-05 before setting manual overrides and approving leave requests.
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month });

    // Seed an approved sickness_bhxh ledger entry for emp1 and sync it into the draft run first.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: o.emp1,
      month,
      kind: 'sickness_bhxh',
      days: '4',
      approved: true,
    });
    await o.exec(o.owner, 'hr.payroll.run.sync_leave', { runId: run.runId });

    let sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    let line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      sicknessBhxhDays: '4',
      sicknessBhxhFromLedger: true,
      maternityBhxhDays: '0',
      maternityBhxhFromLedger: null,
    });

    // Accountant manually overrides both sicknessBhxhDays (with approved ledger row present)
    // and maternityBhxhDays (with no maternity ledger row yet).
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: line1.id,
      inputs: {
        ...line1.inputs,
        sicknessBhxhDays: '2',
        maternityBhxhDays: '5',
      },
    });
    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      sicknessBhxhDays: '2',
      sicknessBhxhFromLedger: false,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: false,
    });

    // 1. Approving unpaid_leave must sync unpaidLeaveDays without overwriting manual BHXH overrides.
    const unpaidReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff1, 'hr.self.leave.request_submit', {
      startOn: '2027-05-03',
      endOn: '2027-05-03',
      kind: 'unpaid_leave',
      days: '1',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: unpaidReq.requestId });

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      unpaidLeaveDays: '1',
      unpaidLeaveFromLedger: true,
      sicknessBhxhDays: '2',
      sicknessBhxhFromLedger: false,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: false,
    });

    // 2. Approving sickness_bhxh must update the ledger (4 + 2 = 6) while preserving manual BHXH overrides.
    const sickOverrideReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff1, 'hr.self.leave.request_submit', {
      startOn: '2027-05-10',
      endOn: '2027-05-11',
      kind: 'sickness_bhxh',
      days: '2',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: sickOverrideReq.requestId });

    const sickLedgerAfter = await adminPool.query<{ days: string; approved: boolean }>(
      `SELECT days::text, approved
       FROM ludy_hr.payroll_leave_entry
       WHERE org_id = $1 AND employee_id = $2 AND month = $3 AND kind = 'sickness_bhxh'`,
      [o.orgId, o.emp1, month],
    );
    expect(sickLedgerAfter.rows).toEqual([{ days: '6.00', approved: true }]);

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      sicknessBhxhDays: '2',
      sicknessBhxhFromLedger: false,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: false,
    });

    // 3. Approving maternity_bhxh must also preserve manual BHXH overrides.
    const matOverrideReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff1, 'hr.self.leave.request_submit', {
      startOn: '2027-05-15',
      endOn: '2027-05-20',
      kind: 'maternity_bhxh',
      days: '6',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: matOverrideReq.requestId });

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      sicknessBhxhDays: '2',
      sicknessBhxhFromLedger: false,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: false,
    });

    // 4. Explicit manual '0' BHXH override is also preserved across subsequent leave-triggered sync.
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: line1.id,
      inputs: {
        ...line1.inputs,
        sicknessBhxhDays: '0',
      },
    });
    const unpaidReq2 = await o.exec<HrSelfLeaveSubmitResult>(o.staff1, 'hr.self.leave.request_submit', {
      startOn: '2027-05-22',
      endOn: '2027-05-22',
      kind: 'unpaid_leave',
      days: '1',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: unpaidReq2.requestId });

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line1 = sheet.lines.find((l) => l.employeeId === o.emp1)!;
    expect(line1.inputs).toMatchObject({
      unpaidLeaveDays: '2',
      unpaidLeaveFromLedger: true,
      sicknessBhxhDays: '0',
      sicknessBhxhFromLedger: false,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: false,
    });

    // 5. On emp2, ledger-synced BHXH fields (fromLedger === true) reset cleanly to '0' and null
    // when the ledger entry is cleared or unapproved before a leave-triggered draft sync.
    const emp2SickReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff2, 'hr.self.leave.request_submit', {
      startOn: '2027-05-04',
      endOn: '2027-05-06',
      kind: 'sickness_bhxh',
      days: '3',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: emp2SickReq.requestId });

    const emp2MatReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff2, 'hr.self.leave.request_submit', {
      startOn: '2027-05-10',
      endOn: '2027-05-14',
      kind: 'maternity_bhxh',
      days: '5',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: emp2MatReq.requestId });

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    let line2 = sheet.lines.find((l) => l.employeeId === o.emp2)!;
    expect(line2.inputs).toMatchObject({
      sicknessBhxhDays: '3',
      sicknessBhxhFromLedger: true,
      maternityBhxhDays: '5',
      maternityBhxhFromLedger: true,
    });

    // Clear sickness_bhxh and unapprove maternity_bhxh in the leave ledger.
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: o.emp2,
      month,
      kind: 'sickness_bhxh',
      days: '0',
    });
    await o.exec(o.owner, 'hr.payroll.leave.set', {
      employeeId: o.emp2,
      month,
      kind: 'maternity_bhxh',
      days: '5',
      approved: false,
    });

    const emp2UnpaidReq = await o.exec<HrSelfLeaveSubmitResult>(o.staff2, 'hr.self.leave.request_submit', {
      startOn: '2027-05-25',
      endOn: '2027-05-25',
      kind: 'unpaid_leave',
      days: '1',
    });
    await o.exec(o.admin, 'hr.leave_request.approve_final', { requestId: emp2UnpaidReq.requestId });

    sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    line2 = sheet.lines.find((l) => l.employeeId === o.emp2)!;
    expect(line2.inputs).toMatchObject({
      unpaidLeaveDays: '1',
      unpaidLeaveFromLedger: true,
      sicknessBhxhDays: '0',
      sicknessBhxhFromLedger: null,
      maternityBhxhDays: '0',
      maternityBhxhFromLedger: null,
    });
  }, 60_000);
});
