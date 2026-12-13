// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 18B Slice 2 (#8567):
//   (a) Standalone Vietnamese public holidays in Projects Workload when HR is OFF
//   (b) HR ON approved leave capacity reduction, half-day leaves, pending-leave exclusion & org holiday overrides
//   (c) Zero leakage of sensitive leave fields (kind, reason, decision_note, hospital_discharge_on, bhxh_certificate_no, display_name, salary)
//   (d) Regular member RLS isolation (sees only own approved leave, never coworkers' leaves) & viewer fallback
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrOrgHolidayOverrideView,
  HrSelfLeaveSubmitResult,
  HrWorkloadAvailabilityResult,
  HrWritten,
  ProjectWorkloadExportCsvResult,
  ProjectWorkloadSummary,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries, type ProjectWorkloadRebalanceAssistSource } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 18B Slice 2: VN Public Holidays & Privacy-Safe HR Leave Sync on PG17 (#8567)', () => {
  const dbName = `ludy_test_w18b_wkld_hr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...projectsQueries],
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

  it('reduces capacity for VN holidays (HR off) & approved HR leaves + overrides (HR on) with zero sensitive leakage and strict RLS', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'w18b', subject: `owner-${tag}`, email: `owner-${tag}@w18b.test`, name: 'Chủ doanh nghiệp' });
    const memberA = await upsertIdentity(db, { issuer: 'w18b', subject: `member-a-${tag}`, email: `a-${tag}@w18b.test`, name: 'Nguyễn An' });
    const memberB = await upsertIdentity(db, { issuer: 'w18b', subject: `member-b-${tag}`, email: `b-${tag}@w18b.test`, name: 'Trần Bình' });
    const viewer = await upsertIdentity(db, { issuer: 'w18b', subject: `viewer-${tag}`, email: `viewer-${tag}@w18b.test`, name: 'Người xem' });

    const { orgId } = await createOrg(rt, asUser(owner), `W18B Workload HR ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, memberA, memberB, viewer],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid)) =>
      rt.execute<O>(cmd, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId });

    // Create seats and tasks in the 2026-04-27..2026-05-03 week (Thu 30/4 + Fri 1/5 are VN public holidays).
    const seatA = (
      await exec<{ positionId: string }>(
        owner,
        'kernel.position.create',
        { title: 'Kỹ sư nền tảng', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        asMfa(owner),
      )
    ).positionId;
    await exec(owner, 'kernel.position.assign', { id: seatA, holder: { type: 'user', userId: memberA } }, asMfa(owner));

    const seatB = (
      await exec<{ positionId: string }>(
        owner,
        'kernel.position.create',
        { title: 'Chuyên viên vận hành', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        asMfa(owner),
      )
    ).positionId;
    await exec(owner, 'kernel.position.assign', { id: seatB, holder: { type: 'user', userId: memberB } }, asMfa(owner));

    const { projectId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Dự án Giao hàng Q2',
    });

    // Task 1 for memberA due Mon 2026-04-27 (1200m = 20h) -> will conflict with memberA's approved leave on 27/4.
    const taskOnLeave = (
      await exec<{ taskId: string }>(owner, 'projects.task.create', {
        projectId,
        title: 'Triển khai cổng thanh toán',
        assigneePositionId: seatA,
        due: '2026-04-27T03:00:00.000Z',
        estimatedMinutes: 1200,
      })
    ).taskId;

    // Task 2 for memberA due Thu 2026-04-30 (600m = 10h) -> falls on VN public holiday 30/4.
    // Total for memberA in week 2026-04-27 = 1800m (30h): below base 40h (2400m), but OVER effective 24h (1440m)!
    const taskOnHoliday = (
      await exec<{ taskId: string }>(owner, 'projects.task.create', {
        projectId,
        title: 'Chốt nghiệm thu lễ 30/4',
        assigneePositionId: seatA,
        due: '2026-04-30T03:00:00.000Z',
        estimatedMinutes: 600,
      })
    ).taskId;

    // =========================================================================
    // (a) Standalone VN public holidays when HR module is OFF
    // =========================================================================
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));

    const summaryHrOff = await query<ProjectWorkloadSummary>(owner, 'projects.workload.summary', {
      horizon: '1w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(summaryHrOff.hrSyncStatus).toBe('hr_unavailable');
    expect(summaryHrOff.window.holidays).toEqual([
      { date: '2026-04-30', name: 'Ngày Giải phóng miền Nam', kind: 'holiday', source: 'vietnam_statutory' },
      { date: '2026-05-01', name: 'Ngày Quốc tế Lao động', kind: 'holiday', source: 'vietnam_statutory' },
    ]);

    const rowAOff = summaryHrOff.members.find((m) => m.userId === memberA)!;
    expect(rowAOff.capacity.weeklyMinutes).toBe(2400); // base capacity unchanged
    expect(rowAOff.weeks[0]!.holidayDays).toBe(2);
    expect(rowAOff.weeks[0]!.holidayDates).toEqual(['2026-04-30', '2026-05-01']);
    expect(rowAOff.weeks[0]!.leaveDays).toBe(0);
    expect(rowAOff.weeks[0]!.leaveDates).toEqual([]);
    expect(rowAOff.weeks[0]!.effectiveWeeklyMinutes).toBe(1440); // 3/5 of 2400
    expect(rowAOff.weeks[0]!.overloaded).toBe(true); // 1800 > 1440 effective
    expect(rowAOff.weeks[0]!.overloadReasons).toEqual(['minutes']);
    expect(rowAOff.weeks[0]!.hasLeaveConflict).toBe(false);

    const taskHolidayOff = rowAOff.weeks[0]!.tasks.find((t) => t.id === taskOnHoliday)!;
    expect(taskHolidayOff.onHolidayConflict).toBe(true);
    expect(taskHolidayOff.onLeaveConflict).toBe(false);

    // =========================================================================
    // (b) Turn HR ON: link employees, approve leaves (with sensitive BHXH data),
    //     leave a pending request unapproved, and add org holiday overrides
    // =========================================================================
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(owner));

    const empA = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Hồ sơ kín Nguyễn An',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '22500000' },
      },
      asMfa(owner),
    );
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empA.employeeId as string, userId: memberA }, asMfa(owner));

    const empB = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Hồ sơ kín Trần Bình',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '19500000' },
      },
      asMfa(owner),
    );
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empB.employeeId as string, userId: memberB }, asMfa(owner));

    // memberA submits sensitive sickness_bhxh leave on Mon 2026-04-27 and owner approves it.
    const leaveA = await exec<HrSelfLeaveSubmitResult>(memberA, 'hr.self.leave.request_submit', {
      startOn: '2026-04-27',
      endOn: '2026-04-27',
      kind: 'sickness_bhxh',
      days: '1',
      reason: 'Điều trị nội trú riêng tư không được lộ',
      hospitalDischargeOn: '2026-04-27',
      bhxhCertificateNo: '998877/C65-HD',
    });
    await exec(owner, 'hr.leave_request.approve_final', {
      requestId: leaveA.requestId,
      note: 'Ghi chú duyệt nội bộ HR',
    });

    // memberB submits one PENDING leave on Tue 2026-04-28 (must be ignored)
    // and one APPROVED half-day annual leave on Wed 2026-04-29.
    await exec<HrSelfLeaveSubmitResult>(memberB, 'hr.self.leave.request_submit', {
      startOn: '2026-04-28',
      endOn: '2026-04-28',
      kind: 'annual_leave',
      days: '1',
      reason: 'Chưa duyệt',
    });
    const leaveBApproved = await exec<HrSelfLeaveSubmitResult>(memberB, 'hr.self.leave.request_submit', {
      startOn: '2026-04-29',
      endOn: '2026-04-29',
      kind: 'annual_leave',
      days: '0.5',
      reason: 'Nghỉ nửa ngày việc gia đình',
    });
    await exec(owner, 'hr.leave_request.approve_final', { requestId: leaveBApproved.requestId });

    // Owner configures org holiday overrides:
    //   - Saturday 2026-05-02 as compensatory_workday (week 1 baseWorkingDays becomes 6)
    //   - Tuesday 2026-05-05 as company holiday (week 2 effectiveWeeklyMinutes becomes 1920)
    await exec<HrOrgHolidayOverrideView>(owner, 'hr.attendance.holidays.upsert', {
      overrideDate: '2026-05-02',
      kind: 'compensatory_workday',
      label: 'Làm bù kỳ nghỉ lễ 30/4',
    });
    await exec<HrOrgHolidayOverrideView>(owner, 'hr.attendance.holidays.upsert', {
      overrideDate: '2026-05-05',
      kind: 'holiday',
      label: 'Ngày thành lập công ty',
    });

    // =========================================================================
    // (c) Direct hr.workload.availability privacy check (zero sensitive leakage)
    // =========================================================================
    const ownerAvailability = await query<HrWorkloadAvailabilityResult>(owner, 'hr.workload.availability', {
      startOn: '2026-04-27',
      endOn: '2026-05-10',
    });
    expect(ownerAvailability.available).toBe(true);
    expect(ownerAvailability.scope).toBe('org');
    expect(ownerAvailability.leaves).toHaveLength(2); // only the 2 approved leaves; pending excluded

    for (const leave of ownerAvailability.leaves) {
      expect(Object.keys(leave).sort()).toEqual(['days', 'endOn', 'startOn', 'userId']);
    }
    const serialized = JSON.stringify(ownerAvailability);
    for (const forbidden of [
      'sickness_bhxh',
      'annual_leave',
      'Điều trị nội trú',
      '998877/C65-HD',
      'Ghi chú duyệt nội bộ HR',
      'Hồ sơ kín',
      '22500000',
      '19500000',
      'hospitalDischargeOn',
      'bhxhCertificateNo',
      'decisionNote',
      'reason',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Owner reads Projects Workload across 2 weeks with HR synced.
    const ownerSummary = await query<ProjectWorkloadSummary>(owner, 'projects.workload.summary', {
      horizon: '2w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(ownerSummary.hrSyncStatus).toBe('synced');
    expect(ownerSummary.window.holidays).toEqual([
      { date: '2026-04-30', name: 'Ngày Giải phóng miền Nam', kind: 'holiday', source: 'vietnam_statutory' },
      { date: '2026-05-01', name: 'Ngày Quốc tế Lao động', kind: 'holiday', source: 'vietnam_statutory' },
      { date: '2026-05-02', name: 'Làm bù kỳ nghỉ lễ 30/4', kind: 'compensatory_workday', source: 'hr_override' },
      { date: '2026-05-05', name: 'Ngày thành lập công ty', kind: 'holiday', source: 'hr_override' },
    ]);

    const ownerRowA = ownerSummary.members.find((m) => m.userId === memberA)!;
    // Week 1: baseWorkingDays = 6 (Mon-Fri + Sat 2/5), holidayDays = 2, leaveDays = 1 => available = 3/6 * 2400 = 1200
    expect(ownerRowA.weeks[0]!.holidayDays).toBe(2);
    expect(ownerRowA.weeks[0]!.leaveDays).toBe(1);
    expect(ownerRowA.weeks[0]!.leaveDates).toEqual(['2026-04-27']);
    expect(ownerRowA.weeks[0]!.effectiveWeeklyMinutes).toBe(1200);
    expect(ownerRowA.weeks[0]!.hasLeaveConflict).toBe(true);
    expect(ownerRowA.weeks[0]!.overloaded).toBe(true);
    expect(ownerRowA.weeks[0]!.tasks.find((t) => t.id === taskOnLeave)?.onLeaveConflict).toBe(true);
    expect(ownerRowA.weeks[0]!.tasks.find((t) => t.id === taskOnLeave)?.onHolidayConflict).toBe(false);
    expect(ownerRowA.weeks[0]!.tasks.find((t) => t.id === taskOnHoliday)?.onHolidayConflict).toBe(true);
    // Week 2: company holiday override on 2026-05-05 => 4/5 * 2400 = 1920
    expect(ownerRowA.weeks[1]!.holidayDays).toBe(1);
    expect(ownerRowA.weeks[1]!.holidayDates).toEqual(['2026-05-05']);
    expect(ownerRowA.weeks[1]!.effectiveWeeklyMinutes).toBe(1920);

    const ownerRowB = ownerSummary.members.find((m) => m.userId === memberB)!;
    // Week 1: only approved 0.5-day leave on 29/4 (pending 28/4 excluded) => available = 3.5/6 * 2400 = 1400
    expect(ownerRowB.weeks[0]!.leaveDays).toBe(0.5);
    expect(ownerRowB.weeks[0]!.leaveDates).toEqual(['2026-04-29']);
    expect(ownerRowB.weeks[0]!.effectiveWeeklyMinutes).toBe(1400);

    // CSV export & rebalance assist source reflect effective capacity & conflicts.
    const csvExport = await query<ProjectWorkloadExportCsvResult>(owner, 'projects.workload.export_csv', {
      horizon: '2w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(csvExport.csv).toContain('Định mức khả dụng (giờ)');
    expect(csvExport.csv).toContain('20.00,2,1'); // memberA week 1 effective 1200m = 20.00h, 2 holidays, 1 leave day

    const assistSource = await query<ProjectWorkloadRebalanceAssistSource>(
      owner,
      'projects.workload.rebalance_assist_source',
      { horizon: '2w', weekStart: '2026-04-27', timeZone: 'Asia/Ho_Chi_Minh' },
    );
    const assistMemberA = assistSource.members.find((m) => m.userId === memberA)!;
    expect(assistSource.holidayDates).toEqual(['2026-04-30', '2026-05-01', '2026-05-05']);
    expect(assistMemberA.weeks[0]!.effectiveWeeklyMinutes).toBe(1200);
    expect(assistMemberA.weeks[0]!.remainingMinutes).toBe(0); // 1200 effective - 1800 estimated -> 0
    expect(assistMemberA.weeks[0]!.leaveDates).toEqual(['2026-04-27']);
    expect(assistMemberA.weeks[0]!.holidayDates).toEqual(['2026-04-30', '2026-05-01']);
    expect(assistSource.tasks.find((t) => t.taskId === taskOnLeave)?.onLeaveConflict).toBe(true);
    expect(assistSource.tasks.find((t) => t.taskId === taskOnHoliday)?.onHolidayConflict).toBe(true);

    // =========================================================================
    // (d) Regular member RLS isolation & viewer graceful fallback
    // =========================================================================
    const memberAAvailability = await query<HrWorkloadAvailabilityResult>(memberA, 'hr.workload.availability', {
      startOn: '2026-04-27',
      endOn: '2026-05-10',
    });
    expect(memberAAvailability.scope).toBe('self_only');
    expect(memberAAvailability.leaves).toEqual([
      { userId: memberA, startOn: '2026-04-27', endOn: '2026-04-27', days: '1' },
    ]);

    const memberASummary = await query<ProjectWorkloadSummary>(memberA, 'projects.workload.summary', {
      horizon: '2w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(memberASummary.hrSyncStatus).toBe('self_only');
    const selfRowA = memberASummary.members.find((m) => m.userId === memberA)!;
    const coworkerRowB = memberASummary.members.find((m) => m.userId === memberB)!;
    expect(selfRowA.weeks[0]!.leaveDays).toBe(1);
    expect(selfRowA.weeks[0]!.leaveDates).toEqual(['2026-04-27']);
    // Coworker memberB's approved leave MUST NOT be visible to regular memberA!
    expect(coworkerRowB.weeks[0]!.leaveDays).toBe(0);
    expect(coworkerRowB.weeks[0]!.leaveDates).toEqual([]);

    // Viewer cannot call hr.workload.availability directly, and workload.summary degrades cleanly to VN statutory holidays.
    await expect(
      query<HrWorkloadAvailabilityResult>(viewer, 'hr.workload.availability', {
        startOn: '2026-04-27',
        endOn: '2026-05-10',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const viewerSummary = await query<ProjectWorkloadSummary>(viewer, 'projects.workload.summary', {
      horizon: '1w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(viewerSummary.hrSyncStatus).toBe('hr_unavailable');
    expect(viewerSummary.window.holidays.map((h) => h.date)).toEqual(['2026-04-30', '2026-05-01']);
    expect(viewerSummary.members.find((m) => m.userId === memberA)!.weeks[0]!.leaveDays).toBe(0);
  });
});
