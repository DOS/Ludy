// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7B DB integration tests (#5379) on real PostgreSQL 17:
// 1. Team Absence Calendar ("Who's Out") aggregating approved leaves and business trips by date range,
//    legal entity, and department, excluding pending/rejected/erased/ended rows and free-text reasons.
// 2. Department teammate overlap warnings (`teammateOverlaps`) on leave & trip approval views.
// 3. Visual Org Chart (`hr.team.org_chart`) and RBAC-safe Internal Directory (`hr.team.directory`)
//    verifying non-admin callers cannot read wages, CCCD, DOB year, tax code, or bank fields (DB & API).
// 4. Deterministic birthdays (DD/MM only, no birth year) & 1+ year anniversaries (`hr.team.celebrations` & `hr.today`).
// 5. Ly absence coverage summary (`hr.absence_coverage_summary` via `generateAbsenceCoverageBrief`)
//    with E1..En / D1..Dk pseudonymization, meter/fallback paths, and audit record.
// 6. SECURITY DEFINER pg_proc hardening checks (prosecdef, search_path, PUBLIC/ludy_auth_reader/ludy_tenant grants).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAbsenceCoverageSnapshot,
  HrDepartmentWritten,
  HrLeaveRequestActionResult,
  HrLeaveRequestView,
  HrSelfLeaveSubmitResult,
  HrSelfTripListResult,
  HrSelfTripSubmitResult,
  HrTeamAbsencesResult,
  HrTeamCelebrationsResult,
  HrTeamDirectoryResult,
  HrTeamOrgChartResult,
  HrTripActionResult,
  HrTripRequestView,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateAbsenceCoverageBrief, type AbsenceCoverageAi, type AbsenceCoveragePorts } from '../src/hr-absence-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 7B team absence calendar, org chart, RBAC directory, celebrations & Ly coverage (#5379)', () => {
  const dbName = `ludy_test_hr7b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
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
      upsertIdentity(db, { issuer: 'hr7b', subject: `${role}-${tag}`, email: `${role}-${tag}@hr7b.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const manager = await person('manager', 'Trưởng Phòng Kỹ Thuật');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const staffC = await person('staffc', 'Lê Minh Châu');
    const unlinked = await person('unlinked', 'Chưa Liên Kết');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 7B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'),
              ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'viewer')`,
      [orgId, admin, manager, staffA, staffB, staffC, unlinked, viewer],
    );
    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`,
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

    return { orgId, defaultEntityId, owner, admin, manager, staffA, staffB, staffC, unlinked, viewer, exec, query };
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
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('covers RBAC directory, org chart, absence calendar + overlaps, celebrations, Ly AI coverage, and pg_proc hardening', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const branchId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh HCM', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    // 1. Departments & active employees with sensitive PII fields (must NEVER leak via directory/org chart/today)
    const { departmentId: deptEng } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kỹ thuật',
      code: 'ENG',
      payFunction: 'production',
    });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptEng, managerUserId: o.manager });

    const { departmentId: deptBranch } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: branchId,
      name: 'Bán hàng HCM',
      code: 'HCM',
      payFunction: 'sales',
    });

    const addStaff = async (opts: {
      name: string;
      userId: string | null;
      departmentId?: string;
      legalEntityId?: string;
      jobTitle: string;
      wage: string;
      birthDate: string;
      effectiveFrom: string;
      idNumber: string;
      bankAccount: string;
      taxCode: string;
    }) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName: opts.name,
          ...(opts.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
          ...(opts.departmentId ? { departmentId: opts.departmentId } : {}),
          jobTitle: opts.jobTitle,
          birthDate: opts.birthDate,
          address: '123 Secret Street',
          identityNumber: opts.idNumber,
          bankCode: 'VCB',
          accountNumber: opts.bankAccount,
          taxCode: opts.taxCode,
          employment: {
            effectiveFrom: opts.effectiveFrom,
            contractType: 'indefinite',
            region: 'I',
            baseWage: opts.wage,
          },
        },
        asMfa(o.owner),
      );
      if (opts.userId) {
        await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId: opts.userId }, asMfa(o.owner));
      }
      return employeeId as string;
    };

    const empMgr = await addStaff({
      name: 'Trưởng Phòng Kỹ Thuật',
      userId: o.manager,
      departmentId: deptEng,
      jobTitle: 'Engineering Manager',
      wage: '45000000',
      birthDate: '1988-11-26',
      effectiveFrom: '2023-11-28',
      idNumber: '001088000001',
      bankAccount: '000011110001',
      taxCode: '0100000001',
    });
    const empA = await addStaff({
      name: 'Nguyễn Văn An',
      userId: o.staffA,
      departmentId: deptEng,
      jobTitle: 'Backend Engineer',
      wage: '35123456',
      birthDate: '1994-11-25',
      effectiveFrom: '2026-02-01',
      idNumber: '001094000002',
      bankAccount: '000022220002',
      taxCode: '0100000002',
    });
    const empB = await addStaff({
      name: 'Trần Thị Bình',
      userId: o.staffB,
      departmentId: deptEng,
      jobTitle: 'Frontend Engineer',
      wage: '29500000',
      birthDate: '1996-05-10',
      effectiveFrom: '2024-11-29',
      idNumber: '001096000003',
      bankAccount: '000033330003',
      taxCode: '0100000000',
    });
    const empC = await addStaff({
      name: 'Lê Minh Châu',
      userId: o.staffC,
      legalEntityId: branchId,
      departmentId: deptBranch,
      jobTitle: 'Sales Lead',
      wage: '27000000',
      birthDate: '1992-07-01',
      effectiveFrom: '2025-05-01',
      idNumber: '001092000004',
      bankAccount: '000044440004',
      taxCode: '0100000004',
    });
    const empEnded = await addStaff({
      name: 'Nhân Viên Đã Nghỉ',
      userId: null,
      departmentId: deptEng,
      jobTitle: 'Former QA',
      wage: '19000000',
      birthDate: '1991-11-25',
      effectiveFrom: '2020-11-25',
      idNumber: '001091000005',
      bankAccount: '000055550005',
      taxCode: '0100000005',
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEnded, endedOn: '2026-10-01' });

    // 2. RBAC Internal Directory & Org Chart verification + strict PII isolation
    const dirAsStaff = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', {});
    expect(dirAsStaff.totalActive).toBe(4);
    expect(dirAsStaff.items.map((i) => i.displayName)).not.toContain('Nhân Viên Đã Nghỉ');

    const serializedDir = JSON.stringify(dirAsStaff);
    for (const secret of [
      '35123456',
      '45000000',
      '001094000002',
      '000022220002',
      '0100000002',
      '123 Secret Street',
      '1994-11-25',
      '1988-11-26',
    ]) {
      expect(serializedDir).not.toContain(secret);
    }

    const dirSearch = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', { search: 'Backend' });
    expect(dirSearch.items.map((i) => i.id)).toEqual([empA]);

    const chartAsStaff = await o.query<HrTeamOrgChartResult>(o.staffA, 'hr.team.org_chart', {});
    expect(chartAsStaff.totalActive).toBe(4);
    const engNode = chartAsStaff.departments.find((d) => d.id === deptEng)!;
    expect(engNode.managerName).toBeTruthy();
    expect(engNode.activeEmployees).toBe(3);
    expect(JSON.stringify(chartAsStaff)).not.toContain('35123456');

    // Unlinked non-manager member, viewer, and cross-org callers are denied
    await expect(o.query(o.unlinked, 'hr.team.directory', {})).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });
    await expect(o.query(o.viewer, 'hr.team.directory', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(o.query(o.unlinked, 'hr.team.org_chart', {})).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });
    expect((await o2.query<HrTeamDirectoryResult>(o2.owner, 'hr.team.directory', {})).items).toEqual([]);

    // Verify DB RLS still blocks non-admin member from reading colleagues' payroll_employee rows directly
    const sqlClient = await appPool.connect();
    let directRows: Array<{ id: string }> = [];
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.staffA, o.orgId);
      await sqlClient.query('SET LOCAL ROLE ludy_tenant');
      const res = await sqlClient.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1`,
        [o.orgId],
      );
      directRows = res.rows;
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }
    expect(directRows.map((r) => r.id)).toEqual([empA]);

    // Verify le_scope isolates directory & org chart to permitted legal entity
    await o.exec(
      o.owner,
      'kernel.member.role.assign',
      { userId: o.staffA, roleKey: 'external_accountant', legalEntityId: o.defaultEntityId },
      asMfa(o.owner),
    );
    const scopedDir = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', {});
    expect(scopedDir.items.some((i) => i.id === empC)).toBe(false);
    expect(scopedDir.items.map((i) => i.id)).toContain(empB);

    // 3. Team Absence Calendar ("Who's Out") & Department Teammate Overlap Warnings
    // Approved leave for empA (2026-12-08..2026-12-09) + approved business trip for empMgr (2026-12-09..2026-12-10)
    const leaveA = await o.exec<HrSelfLeaveSubmitResult>(o.staffA, 'hr.self.leave.request_submit', {
      startOn: '2026-12-08',
      endOn: '2026-12-09',
      kind: 'annual_leave',
      days: '2',
      reason: 'Lý do riêng tư A',
    });
    await o.exec<HrLeaveRequestActionResult>(o.manager, 'hr.leave_request.approve_l1', { requestId: leaveA.requestId });
    await o.exec<HrLeaveRequestActionResult>(o.owner, 'hr.leave_request.approve_final', { requestId: leaveA.requestId });

    const tripMgr = await o.exec<HrSelfTripSubmitResult>(o.manager, 'hr.self.business_trip.submit', {
      destination: 'Đà Nẵng bí mật',
      purpose: 'Gặp đối tác',
      startOn: '2026-12-09',
      endOn: '2026-12-10',
      estimatedAllowance: '2500000',
    });
    await o.exec<HrTripActionResult>(o.owner, 'hr.business_trip.approve_final', { requestId: tripMgr.requestId });

    // Pending leave & pending trip for empB overlapping empA & empMgr on 2026-12-09 in deptEng
    const leaveB = await o.exec<HrSelfLeaveSubmitResult>(o.staffB, 'hr.self.leave.request_submit', {
      startOn: '2026-12-09',
      endOn: '2026-12-10',
      kind: 'annual_leave',
      days: '2',
      reason: 'Việc gia đình B',
    });
    const tripB = await o.exec<HrSelfTripSubmitResult>(o.staffB, 'hr.self.business_trip.submit', {
      destination: 'Cần Thơ',
      purpose: 'Triển khai khách hàng',
      startOn: '2026-12-08',
      endOn: '2026-12-09',
      estimatedAllowance: '1000000',
    });

    const calendar = await o.query<HrTeamAbsencesResult>(o.staffB, 'hr.team.absences', {
      startOn: '2026-12-01',
      endOn: '2026-12-15',
      departmentId: deptEng,
    });
    expect(calendar.items.map((i) => `${i.source}:${i.employeeId}`).sort()).toEqual(
      [`leave:${empA}`, `trip:${empMgr}`].sort(),
    );
    expect(JSON.stringify(calendar)).not.toContain('Lý do riêng tư A');
    expect(JSON.stringify(calendar)).not.toContain('Đà Nẵng bí mật');
    expect(JSON.stringify(calendar)).not.toContain('2500000');

    // Pending leave & trip approval views carry teammateOverlaps for deptEng
    const adminLeaves = await o.query<HrLeaveRequestView[]>(o.owner, 'hr.leave_request.list', { status: 'pending_l1' });
    const pendingLeaveB = adminLeaves.find((r) => r.id === leaveB.requestId)!;
    expect(pendingLeaveB.teammateOverlaps?.map((ov) => ov.employeeId).sort()).toEqual([empA, empMgr].sort());

    const mgrLeaves = await o.query<HrLeaveRequestView[]>(o.manager, 'hr.self.leave.requests', { scope: 'team' });
    expect(mgrLeaves.find((r) => r.id === leaveB.requestId)?.teammateOverlaps?.length).toBe(2);

    const adminTrips = await o.query<HrTripRequestView[]>(o.owner, 'hr.business_trip.list', { status: 'pending_l1' });
    expect(adminTrips.find((r) => r.id === tripB.requestId)?.teammateOverlaps?.map((ov) => ov.employeeId).sort()).toEqual(
      [empA, empMgr].sort(),
    );

    const mgrTrips = await o.query<HrSelfTripListResult>(o.manager, 'hr.self.business_trip.list', {});
    expect(mgrTrips.l1Queue.find((r) => r.id === tripB.requestId)?.teammateOverlaps?.length).toBe(2);

    // 4. Deterministic Birthdays (DD/MM only, zero birth year) & 1+ year Work Anniversaries (`0đ` AI)
    const celebrations = await o.query<HrTeamCelebrationsResult>(o.staffB, 'hr.team.celebrations', {
      windowDays: 10,
      now: '2026-11-22T10:00:00+07:00',
    });
    expect(celebrations.items).toEqual([
      {
        employeeId: empA,
        displayName: 'Nguyễn Văn An',
        departmentId: deptEng,
        departmentName: 'Kỹ thuật',
        kind: 'birthday',
        dayMonth: '25/11',
        occurrenceDate: '2026-11-25',
        yearsOfService: null,
      },
      {
        employeeId: empMgr,
        displayName: 'Trưởng Phòng Kỹ Thuật',
        departmentId: deptEng,
        departmentName: 'Kỹ thuật',
        kind: 'birthday',
        dayMonth: '26/11',
        occurrenceDate: '2026-11-26',
        yearsOfService: null,
      },
      {
        employeeId: empMgr,
        displayName: 'Trưởng Phòng Kỹ Thuật',
        departmentId: deptEng,
        departmentName: 'Kỹ thuật',
        kind: 'anniversary',
        dayMonth: '28/11',
        occurrenceDate: '2026-11-28',
        yearsOfService: 3,
      },
      {
        employeeId: empB,
        displayName: 'Trần Thị Bình',
        departmentId: deptEng,
        departmentName: 'Kỹ thuật',
        kind: 'anniversary',
        dayMonth: '29/11',
        occurrenceDate: '2026-11-29',
        yearsOfService: 2,
      },
    ]);
    const celJson = JSON.stringify(celebrations);
    expect(celJson).not.toContain('1994');
    expect(celJson).not.toContain('1988');

    const staffToday = await o.query<TodayItem[]>(o.staffB, 'hr.today', { now: '2026-11-22T10:00:00+07:00' });
    expect(staffToday.find((i) => i.id === 'team-birthdays')).toMatchObject({
      count: 2,
      title: { key: 'hr.teamBirthdays', params: { count: 2, date: '25/11' } },
      href: '/hr/my',
    });
    expect(staffToday.find((i) => i.id === 'team-anniversaries')).toMatchObject({
      count: 2,
      title: { key: 'hr.teamAnniversaries', params: { count: 2, date: '28/11' } },
      href: '/hr/my',
    });

    // 5. Ly absence coverage summary (`hr.absence_coverage_summary`): AI off fallback + pseudonymized AI path + audit
    await expect(o.query(o.staffB, 'hr.team.absence_coverage.read', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const coveragePorts = (userId: string): AbsenceCoveragePorts => ({
      read: (inp) => o.query<HrAbsenceCoverageSnapshot>(userId, 'hr.team.absence_coverage.read', inp),
      record: (leId, departmentId, startOn, endOn, aiReason, absenceCount) =>
        o.exec(userId, 'hr.team.absence_coverage.audit', {
          legalEntityId: leId,
          departmentId,
          startOn,
          endOn,
          aiReason,
          absenceCount,
        }),
    });

    const offAi: AbsenceCoverageAi = { reader: null, budget: new DraftBudget() };
    const offBrief = await generateAbsenceCoverageBrief(offAi, coveragePorts(o.manager), o.orgId, o.manager, {
      startOn: '2026-12-08',
      endOn: '2026-12-10',
      lang: 'vi',
    });
    expect(offBrief.tainted).toBe(true);
    expect(offBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(offBrief.summary).toContain('Kỹ thuật');

    let capturedPrompt = '';
    const liveAi: AbsenceCoverageAi = {
      reader: {
        absenceCoverageSummary: async (inp) => {
          const { summarizeAbsenceCoverage } = await import('@ludy/agent');
          return summarizeAbsenceCoverage(inp, {
            generate: async ({ prompt }) => {
              capturedPrompt = prompt;
              const parsed = JSON.parse(prompt) as {
                departments: Array<{ deptAlias: string; absentCount: number; pendingCount: number }>;
                absences: Array<{ alias: string; startOn: string }>;
              };
              const d1 = parsed.departments[0]!.deptAlias;
              const e1 = parsed.absences[0]!.alias;
              return {
                output: {
                  summary: `Phòng ${d1} có ${parsed.departments[0]!.absentCount} người đã duyệt vắng và ${parsed.departments[0]!.pendingCount} đơn chờ duyệt, gồm ${e1}.`,
                  highlights: [`${d1}: ${e1} vắng từ ${parsed.absences[0]!.startOn}.`],
                },
              };
            },
          });
        },
      },
      budget: new DraftBudget(),
    };
    const liveBrief = await generateAbsenceCoverageBrief(liveAi, coveragePorts(o.manager), o.orgId, o.manager, {
      startOn: '2026-12-08',
      endOn: '2026-12-10',
      lang: 'vi',
    });
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');
    expect(capturedPrompt).not.toContain('Trần Thị Bình');
    expect(capturedPrompt).not.toContain('Kỹ thuật');
    expect(liveBrief.tainted).toBe(true);
    expect(liveBrief.ai).toEqual({ ok: true, reason: 'ok' });
    expect(liveBrief.summary).toContain('Kỹ thuật');

    const auditCount = (
      await adminPool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.team.absence_coverage.audit'`,
        [o.orgId],
      )
    ).rows[0]!.c;
    expect(auditCount).toBe(2);

    // 6. Verify SECURITY DEFINER pg_proc hardening for all Stage 7B SQL helpers
    for (const fn of [
      'ludy_hr.has_team_visibility(uuid, uuid)',
      'ludy_hr.team_directory_list(uuid, uuid)',
      'ludy_hr.team_org_chart_departments(uuid, uuid)',
      'ludy_hr.team_approved_absences(uuid, date, date, uuid, uuid)',
      'ludy_hr.team_celebrations_upcoming(uuid, date, integer)',
    ]) {
      const meta = (
        await adminPool.query<{
          prosecdef: boolean;
          proconfig: string[];
          pub_exec: boolean;
          auth_reader_exec: boolean;
          tenant_exec: boolean;
        }>(
          `SELECT p.prosecdef,
                  p.proconfig,
                  pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                  pg_catalog.has_function_privilege('ludy_auth_reader', p.oid, 'EXECUTE') AS auth_reader_exec,
                  pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec
             FROM pg_catalog.pg_proc p
            WHERE p.oid = $1::pg_catalog.regprocedure`,
          [fn],
        )
      ).rows[0];
      expect(meta, fn).toEqual({
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        auth_reader_exec: false,
        tenant_exec: true,
      });
    }
  });

  it('aligns has_team_visibility for wildcard le_scope with explicit legalEntityId and enforces narrowed le_scope on manager absence coverage (#5451)', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    const branchId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh HCM', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const { departmentId: deptEng } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kỹ thuật',
      code: 'ENG',
      payFunction: 'production',
    });
    const { departmentId: deptBranch } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: branchId,
      name: 'Bán hàng HCM',
      code: 'HCM',
      payFunction: 'sales',
    });
    // Manager oversees departments across both legal entities
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptEng, managerUserId: o.manager });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptBranch, managerUserId: o.manager });

    let staffSeq = 0;
    const addStaff = async (opts: {
      name: string;
      userId: string;
      departmentId: string;
      legalEntityId?: string;
      jobTitle: string;
    }) => {
      const seq = String(++staffSeq).padStart(4, '0');
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName: opts.name,
          ...(opts.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
          departmentId: opts.departmentId,
          jobTitle: opts.jobTitle,
          birthDate: '1994-05-15',
          address: '456 Private Street',
          identityNumber: `00109400${seq}`,
          bankCode: 'VCB',
          accountNumber: `00008800${seq}`,
          taxCode: `010000${seq}`,
          employment: {
            effectiveFrom: '2025-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '30000000',
          },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId: opts.userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empMgr = await addStaff({
      name: 'Trưởng Phòng Kỹ Thuật',
      userId: o.manager,
      departmentId: deptEng,
      jobTitle: 'Engineering Manager',
    });
    const empA = await addStaff({
      name: 'Nguyễn Văn An',
      userId: o.staffA,
      departmentId: deptEng,
      jobTitle: 'Backend Engineer',
    });
    const empB = await addStaff({
      name: 'Trần Thị Bình',
      userId: o.staffB,
      departmentId: deptEng,
      jobTitle: 'Frontend Engineer',
    });
    const empC = await addStaff({
      name: 'Lê Minh Châu',
      userId: o.staffC,
      legalEntityId: branchId,
      departmentId: deptBranch,
      jobTitle: 'Sales Lead',
    });

    // Seed approved + pending absences in BOTH HQ (deptEng) and HCM branch (deptBranch)
    const leaveHqApproved = await o.exec<HrSelfLeaveSubmitResult>(o.staffA, 'hr.self.leave.request_submit', {
      startOn: '2026-12-08',
      endOn: '2026-12-08',
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ phép HQ',
    });
    await o.exec<HrLeaveRequestActionResult>(o.manager, 'hr.leave_request.approve_l1', { requestId: leaveHqApproved.requestId });
    await o.exec<HrLeaveRequestActionResult>(o.owner, 'hr.leave_request.approve_final', { requestId: leaveHqApproved.requestId });

    const leaveHqPending = await o.exec<HrSelfLeaveSubmitResult>(o.staffB, 'hr.self.leave.request_submit', {
      startOn: '2026-12-09',
      endOn: '2026-12-09',
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ chờ duyệt HQ',
    });
    const tripHqPending = await o.exec<HrSelfTripSubmitResult>(o.staffB, 'hr.self.business_trip.submit', {
      destination: 'Hải Phòng',
      purpose: 'Công tác HQ',
      startOn: '2026-12-10',
      endOn: '2026-12-10',
      estimatedAllowance: '1200000',
    });

    const leaveBranchApproved = await o.exec<HrSelfLeaveSubmitResult>(o.staffC, 'hr.self.leave.request_submit', {
      startOn: '2026-12-08',
      endOn: '2026-12-08',
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ phép HCM',
    });
    await o.exec<HrLeaveRequestActionResult>(o.manager, 'hr.leave_request.approve_l1', { requestId: leaveBranchApproved.requestId });
    await o.exec<HrLeaveRequestActionResult>(o.owner, 'hr.leave_request.approve_final', { requestId: leaveBranchApproved.requestId });

    const leaveBranchPending = await o.exec<HrSelfLeaveSubmitResult>(o.staffC, 'hr.self.leave.request_submit', {
      startOn: '2026-12-09',
      endOn: '2026-12-09',
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ chờ duyệt HCM',
    });
    const tripBranchPending = await o.exec<HrSelfTripSubmitResult>(o.staffC, 'hr.self.business_trip.submit', {
      destination: 'Cần Thơ',
      purpose: 'Công tác HCM',
      startOn: '2026-12-10',
      endOn: '2026-12-10',
      estimatedAllowance: '1500000',
    });

    // 1. Wildcard v_le_scope ('*') + explicit p_legal_entity_id alignment for non-admin active members:
    // staffA is an active employee in defaultEntityId (HQ) with wildcard le_scope ['*'] and passes explicit branchId.
    const dirWildcardBranch = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', {
      legalEntityId: branchId,
    });
    expect(dirWildcardBranch.items.map((i) => i.id)).toEqual([empC]);
    expect(dirWildcardBranch.totalActive).toBe(1);

    const chartWildcardBranch = await o.query<HrTeamOrgChartResult>(o.staffA, 'hr.team.org_chart', {
      legalEntityId: branchId,
    });
    expect(chartWildcardBranch.departments.map((d) => d.id)).toEqual([deptBranch]);
    expect(chartWildcardBranch.totalActive).toBe(1);

    const absencesWildcardBranch = await o.query<HrTeamAbsencesResult>(o.staffA, 'hr.team.absences', {
      startOn: '2026-12-01',
      endOn: '2026-12-15',
      legalEntityId: branchId,
    });
    expect(absencesWildcardBranch.items.map((i) => i.requestId)).toEqual([leaveBranchApproved.requestId]);

    // Cross-org foreign legalEntityId returns empty even when an active employee exists in o2
    const { employeeId: o2EmpId } = await o2.exec<HrWritten>(
      o2.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nhân Viên Tổ Chức Khác',
        legalEntityId: o2.defaultEntityId,
        jobTitle: 'External Staff',
        birthDate: '1993-04-10',
        address: '789 Other Org Street',
        identityNumber: '001093009999',
        bankCode: 'VCB',
        accountNumber: '000099009999',
        taxCode: '0100009999',
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '25000000',
        },
      },
      asMfa(o2.owner),
    );
    const o2OwnDir = await o2.query<HrTeamDirectoryResult>(o2.owner, 'hr.team.directory', {
      legalEntityId: o2.defaultEntityId,
    });
    expect(o2OwnDir.items.map((i) => i.id)).toEqual([o2EmpId]);

    const dirForeignLe = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', {
      legalEntityId: o2.defaultEntityId,
    });
    expect(dirForeignLe.items).toEqual([]);
    expect(dirForeignLe.totalActive).toBe(0);

    // Unlinked non-manager member & viewer remain denied even with wildcard le_scope + explicit legalEntityId
    await expect(o.query(o.unlinked, 'hr.team.directory', { legalEntityId: branchId })).rejects.toMatchObject({
      code: 'HR_SELF_NOT_LINKED',
    });
    await expect(
      o.query(o.unlinked, 'hr.team.absences', {
        startOn: '2026-12-01',
        endOn: '2026-12-15',
        legalEntityId: branchId,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });
    await expect(o.query(o.viewer, 'hr.team.directory', { legalEntityId: branchId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // Narrowing staffA's le_scope to defaultEntityId blocks explicit out-of-scope branchId while keeping HQ accessible
    await o.exec(
      o.owner,
      'kernel.member.role.assign',
      { userId: o.staffA, roleKey: 'external_accountant', legalEntityId: o.defaultEntityId },
      asMfa(o.owner),
    );
    const dirScopedHq = await o.query<HrTeamDirectoryResult>(o.staffA, 'hr.team.directory', {
      legalEntityId: o.defaultEntityId,
    });
    expect(dirScopedHq.items.map((i) => i.id).sort()).toEqual([empMgr, empA, empB].sort());
    await expect(o.query(o.staffA, 'hr.team.directory', { legalEntityId: branchId })).rejects.toMatchObject({
      code: 'HR_SELF_NOT_LINKED',
    });
    await expect(
      o.query(o.staffA, 'hr.team.absences', {
        startOn: '2026-12-01',
        endOn: '2026-12-15',
        legalEntityId: branchId,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });

    // 2. Department manager absence coverage before vs after narrowing le_scope:
    // Baseline: wildcard manager sees both managed departments (HQ + HCM branch) and can filter to branchId.
    const wideCoverage = await o.query<HrAbsenceCoverageSnapshot>(o.manager, 'hr.team.absence_coverage.read', {
      startOn: '2026-12-08',
      endOn: '2026-12-10',
    });
    expect(wideCoverage.departments.map((d) => d.departmentId).sort()).toEqual([deptEng, deptBranch].sort());
    expect(wideCoverage.absences.map((a) => a.requestId).sort()).toEqual(
      [
        leaveHqApproved.requestId,
        leaveHqPending.requestId,
        tripHqPending.requestId,
        leaveBranchApproved.requestId,
        leaveBranchPending.requestId,
        tripBranchPending.requestId,
      ].sort(),
    );

    const wideBranchCoverage = await o.query<HrAbsenceCoverageSnapshot>(o.manager, 'hr.team.absence_coverage.read', {
      legalEntityId: branchId,
      startOn: '2026-12-08',
      endOn: '2026-12-10',
    });
    expect(wideBranchCoverage.departments.map((d) => d.departmentId)).toEqual([deptBranch]);
    expect(wideBranchCoverage.absences.map((a) => a.requestId).sort()).toEqual(
      [leaveBranchApproved.requestId, leaveBranchPending.requestId, tripBranchPending.requestId].sort(),
    );

    // Narrow manager's le_scope to defaultEntityId (HQ only) even though manager_user_id still holds deptBranch
    await o.exec(
      o.owner,
      'kernel.member.role.assign',
      { userId: o.manager, roleKey: 'external_accountant', legalEntityId: o.defaultEntityId },
      asMfa(o.owner),
    );

    // Omitting legalEntityId must exclude out-of-scope deptBranch and all its approved/pending leaves & trips
    const scopedCoverage = await o.query<HrAbsenceCoverageSnapshot>(o.manager, 'hr.team.absence_coverage.read', {
      startOn: '2026-12-08',
      endOn: '2026-12-10',
    });
    expect(scopedCoverage.departments.map((d) => d.departmentId)).toEqual([deptEng]);
    expect(scopedCoverage.absences.map((a) => a.requestId).sort()).toEqual(
      [leaveHqApproved.requestId, leaveHqPending.requestId, tripHqPending.requestId].sort(),
    );
    const scopedJson = JSON.stringify(scopedCoverage);
    expect(scopedJson).not.toContain('Bán hàng HCM');
    expect(scopedJson).not.toContain('Lê Minh Châu');

    // Explicit in-scope legalEntityId still succeeds
    const scopedHqCoverage = await o.query<HrAbsenceCoverageSnapshot>(o.manager, 'hr.team.absence_coverage.read', {
      legalEntityId: o.defaultEntityId,
      startOn: '2026-12-08',
      endOn: '2026-12-10',
    });
    expect(scopedHqCoverage.departments.map((d) => d.departmentId)).toEqual([deptEng]);

    // Explicit out-of-scope legalEntityId or departmentId is forbidden on both .read and .audit
    await expect(
      o.query(o.manager, 'hr.team.absence_coverage.read', {
        legalEntityId: branchId,
        startOn: '2026-12-08',
        endOn: '2026-12-10',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.query(o.manager, 'hr.team.absence_coverage.read', {
        departmentId: deptBranch,
        startOn: '2026-12-08',
        endOn: '2026-12-10',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.manager, 'hr.team.absence_coverage.audit', {
        legalEntityId: branchId,
        departmentId: deptBranch,
        startOn: '2026-12-08',
        endOn: '2026-12-10',
        aiReason: 'off',
        absenceCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.manager, 'hr.team.absence_coverage.audit', {
        legalEntityId: null,
        departmentId: deptBranch,
        startOn: '2026-12-08',
        endOn: '2026-12-10',
        aiReason: 'off',
        absenceCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
