// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 S19-2 (#8006) DB integration tests on PostgreSQL 17:
// 1. Self-service timesheet queries (`hr.self.timesheet.list`, `hr.self.timesheet.get`):
//    unlinked graceful empty vs 403, draft periods hidden, cross-employee 404 isolation,
//    deep-link lookup by `periodId`, `confirmationId`, and `month`.
// 2. Self-service confirm & dispute (`hr.self.timesheet.confirm`, `hr.self.timesheet.dispute`):
//    correctionId ownership validation (`HR_TIMESHEET_CORRECTION_NOT_FOUND`),
//    PDPL redaction (dispute reason never leaked into `audit_event`),
//    dispute -> L1 manager `hr.timesheet_confirmation.resolve_dispute` (`requireReconfirm: true`) -> self confirm,
//    idempotent double-confirm, 409 state guards (`HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION`,
//    `HR_TIMESHEET_ALREADY_CONFIRMED`, `HR_TIMESHEET_ALREADY_DISPUTED`, `HR_TIMESHEET_PERIOD_NOT_PUBLISHED`),
//    and clean `hr.timesheet_period.lock` once all rows confirmed.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAttendanceCorrectionActionResult,
  HrSelfTimesheetItem,
  HrSelfTimesheetListResult,
  HrTimesheetConfirmationResolveDisputeResult,
  HrTimesheetPeriodGetResult,
  HrTimesheetPeriodLockResult,
  HrTimesheetPeriodPublishResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 19 S19-2 Self-Service Timesheet Sign-off & Dispute (#8006)', () => {
  const dbName = `ludy_test_hr19b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const vault = new CredentialVault([root]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const makePerson = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr19b',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr19b.test`,
        name: null,
      });

    const owner = await makePerson('owner');
    const managerA = await makePerson('mgr-a');
    const staffA = await makePerson('staff-a');
    const staffB = await makePerson('staff-b');
    const unlinkedUser = await makePerson('unlinked');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Xác nhận công ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`,
      [orgId, managerA, staffA, staffB, unlinkedUser],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const deptA = await exec<{ departmentId?: string; id?: string }>(owner, 'hr.department.add', { name: 'Vận hành' });
    const deptB = await exec<{ departmentId?: string; id?: string }>(owner, 'hr.department.add', { name: 'Kinh doanh' });
    const deptAId = deptA.departmentId ?? deptA.id!;
    const deptBId = deptB.departmentId ?? deptB.id!;
    await exec(owner, 'hr.department.set_manager', { departmentId: deptAId, managerUserId: managerA });

    const empARes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Minh Khôi',
      departmentId: deptAId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '16000000' },
    });
    const empBRes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Phạm Thu Hà',
      departmentId: deptBId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '19000000' },
    });
    const empAId = empARes.employeeId!;
    const empBId = empBRes.employeeId!;

    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: staffA });
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: staffB });

    const leRow = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!;

    return {
      orgId,
      slug,
      legalEntityId: leRow.id,
      owner,
      managerA,
      staffA,
      staffB,
      unlinkedUser,
      deptAId,
      deptBId,
      empAId,
      empBId,
      exec,
      query,
    };
  }

  it('enforces draft hiding, cross-employee isolation, correction link validation, dispute -> L1 resolve -> confirm -> lock', async () => {
    const o = await seedOrg();
    const draftMonth = '2026-07';
    const openMonth = '2026-08';

    // 1. Unlinked user gets empty list and 403 on get/confirm/dispute.
    const unlinkedList = await o.query<HrSelfTimesheetListResult>(o.unlinkedUser, 'hr.self.timesheet.list', {});
    expect(unlinkedList).toEqual({ employeeId: null, items: [] });
    await expect(
      o.query(o.unlinkedUser, 'hr.self.timesheet.get', { month: openMonth }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    // 2. Seed a 'draft' period & confirmation directly; self-service must never expose draft periods.
    const draftPeriodRow = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.timesheet_period (org_id, legal_entity_id, month, status)
         VALUES ($1, $2, $3, 'draft') RETURNING id`,
        [o.orgId, o.legalEntityId, draftMonth],
      )
    ).rows[0]!;
    const draftConfRow = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_hr.timesheet_confirmation (org_id, legal_entity_id, period_id, employee_id, department_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [o.orgId, o.legalEntityId, draftPeriodRow.id, o.empAId, o.deptAId],
      )
    ).rows[0]!;

    const listWhileDraft = await o.query<HrSelfTimesheetListResult>(o.staffA, 'hr.self.timesheet.list', {});
    expect(listWhileDraft.employeeId).toBe(o.empAId);
    expect(listWhileDraft.items).toHaveLength(0);

    await expect(
      o.query(o.staffA, 'hr.self.timesheet.get', { periodId: draftPeriodRow.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND', status: 404 });

    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', { confirmationId: draftConfRow.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND', status: 404 });

    // 3. Record attendance & publish August 2026.
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-08-03',
      checkedInAt: '2026-08-03T08:00:00+07:00',
      checkedOutAt: '2026-08-03T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Ngày công 1',
    });

    const pub = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month: openMonth,
      deadlineAt: '2026-09-02T17:00:00+07:00',
      notifyEmployees: false,
    });
    expect(pub.period.status).toBe('published');

    const periodGet = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', {
      month: openMonth,
    });
    const empAConf = periodGet.rows.find((r) => r.employeeId === o.empAId)!;
    const empBConf = periodGet.rows.find((r) => r.employeeId === o.empBId)!;

    // 4. Self list & get by periodId, confirmationId, and month.
    const selfListA = await o.query<HrSelfTimesheetListResult>(o.staffA, 'hr.self.timesheet.list', {});
    expect(selfListA.items).toHaveLength(1);
    expect(selfListA.items[0]!.period.id).toBe(pub.period.id);
    expect(selfListA.items[0]!.confirmation.workedDays).toBe('1.00');
    expect(selfListA.items[0]!.confirmation.workedHours).toBe('8.00');

    const selfByPeriod = await o.query<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.get', {
      periodId: pub.period.id,
    });
    expect(selfByPeriod.confirmation.id).toBe(empAConf.id);

    const selfByConf = await o.query<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.get', {
      confirmationId: empAConf.id,
    });
    expect(selfByConf.period.month).toBe(openMonth);

    const selfByMonth = await o.query<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.get', {
      month: openMonth,
    });
    expect(selfByMonth.confirmation.id).toBe(empAConf.id);

    // 5. Cross-employee isolation: staffA cannot get/confirm/dispute staffB's confirmationId (404).
    await expect(
      o.query(o.staffA, 'hr.self.timesheet.get', { confirmationId: empBConf.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND', status: 404 });
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', { confirmationId: empBConf.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND', status: 404 });
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.dispute', { confirmationId: empBConf.id, reason: 'Không phải dòng của tôi' }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CONFIRMATION_NOT_FOUND', status: 404 });

    // 6. Correction link ownership: staffA cannot link staffB's correction request.
    const corrB = await o.exec<HrAttendanceCorrectionActionResult>(o.staffB, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-08-05',
      kind: 'missed_checkout',
      requestedCheckIn: '2026-08-05T08:30:00+07:00',
      requestedCheckOut: '2026-08-05T17:30:00+07:00',
      reason: 'Quên chấm ra của Hà',
    });
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.dispute', {
        confirmationId: empAConf.id,
        reason: 'Thử gắn đơn giải trình của người khác',
        correctionId: corrB.requestId,
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_CORRECTION_NOT_FOUND', status: 404 });

    // 7. staffA submits own correction and disputes with linked correctionId; PDPL redacts reason from audit_event.
    const corrA = await o.exec<HrAttendanceCorrectionActionResult>(o.staffA, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-08-04',
      kind: 'missed_checkout',
      requestedCheckIn: '2026-08-04T08:00:00+07:00',
      requestedCheckOut: '2026-08-04T17:30:00+07:00',
      reason: 'Đi gặp khách hàng quận 1',
    });
    const secretDisputeNote = 'Thiếu công ngày 04/08 do đi gặp khách hàng VIP';
    const disputed = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.dispute', {
      confirmationId: empAConf.id,
      reason: secretDisputeNote,
      correctionId: corrA.requestId,
    });
    expect(disputed.confirmation.status).toBe('disputed');
    expect(disputed.confirmation.disputeReason).toBe(secretDisputeNote);
    expect(disputed.confirmation.correctionId).toBe(corrA.requestId);

    const auditRows = (
      await adminPool.query<{ detail: string | null }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.self.timesheet.dispute' AND target_id = $2`,
        [o.orgId, empAConf.id],
      )
    ).rows;
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows.map((r) => r.detail ?? '').join(' ')).not.toContain(secretDisputeNote);

    // 8. Cannot confirm or re-dispute while disputed.
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', { confirmationId: empAConf.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION', status: 409 });
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.dispute', { confirmationId: empAConf.id, reason: 'Gửi lại lần 2' }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_ALREADY_DISPUTED', status: 409 });

    // 9. L1 manager of deptA resolves dispute with requireReconfirm: true -> status returns to 'pending'.
    const resolvedByL1 = await o.exec<HrTimesheetConfirmationResolveDisputeResult>(
      o.managerA,
      'hr.timesheet_confirmation.resolve_dispute',
      {
        confirmationId: empAConf.id,
        requireReconfirm: true,
        resolutionNote: 'Đã kiểm tra đơn giải trình ngày 04/08, mời bạn xác nhận lại',
        notifyEmployee: false,
      },
    );
    expect(resolvedByL1.confirmation.status).toBe('pending');
    expect(resolvedByL1.confirmation.resolutionNote).toBe(
      'Đã kiểm tra đơn giải trình ngày 04/08, mời bạn xác nhận lại',
    );

    // 9b. Re-disputing without a correction clears stale correction_id and audit hasCorrectionLink (#8006).
    const redisputedWithoutCorrection = await o.exec<HrSelfTimesheetItem>(
      o.staffA,
      'hr.self.timesheet.dispute',
      {
        confirmationId: empAConf.id,
        reason: 'Kiểm tra lại vẫn thiếu 0.5 ngày công phép',
        correctionId: null,
      },
    );
    expect(redisputedWithoutCorrection.confirmation.status).toBe('disputed');
    expect(redisputedWithoutCorrection.confirmation.correctionId).toBeNull();
    const redisputeAuditRows = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.self.timesheet.dispute' AND target_id = $2
        ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [o.orgId, empAConf.id],
    );
    expect(redisputeAuditRows.rows[0]?.detail.hasCorrectionLink).toBe(false);

    const resolvedAgainByL1 = await o.exec<HrTimesheetConfirmationResolveDisputeResult>(
      o.managerA,
      'hr.timesheet_confirmation.resolve_dispute',
      {
        confirmationId: empAConf.id,
        requireReconfirm: true,
        resolutionNote: 'Đã bổ sung 0.5 ngày công phép, mời bạn xác nhận lại',
        notifyEmployee: false,
      },
    );
    expect(resolvedAgainByL1.confirmation.status).toBe('pending');

    // 10. staffA confirms, double-confirm is idempotent, post-confirm dispute returns 409.
    const confirmedA = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.confirm', {
      confirmationId: empAConf.id,
    });
    expect(confirmedA.confirmation.status).toBe('confirmed');
    expect(confirmedA.confirmation.confirmedBy).toBe(o.staffA);

    const idempotentConfirmA = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.confirm', {
      confirmationId: empAConf.id,
    });
    expect(idempotentConfirmA.confirmation.status).toBe('confirmed');

    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.dispute', { confirmationId: empAConf.id, reason: 'Đổi ý sau xác nhận' }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_ALREADY_CONFIRMED', status: 409 });

    // 11. staffB confirms -> non-force lock blocks while corrections are pending -> cancel both -> lock cleanly -> locked period refuses confirm/dispute (409) but stays readable.
    await o.exec<HrSelfTimesheetItem>(o.staffB, 'hr.self.timesheet.confirm', {
      confirmationId: empBConf.id,
    });
    await expect(
      o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
        periodId: pub.period.id,
        forceLock: false,
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_LOCK_BLOCKED', status: 409 });

    await o.exec(o.staffA, 'hr.self.attendance.corrections.cancel', { requestId: corrA.requestId });
    await o.exec(o.staffB, 'hr.self.attendance.corrections.cancel', { requestId: corrB.requestId });

    const locked = await o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
      periodId: pub.period.id,
      forceLock: false,
    });
    expect(locked.period.status).toBe('locked');
    expect(locked.counts).toEqual({ total: 2, pending: 0, confirmed: 2, disputed: 0, resolved: 0 });

    const listLocked = await o.query<HrSelfTimesheetListResult>(o.staffA, 'hr.self.timesheet.list', {});
    expect(listLocked.items[0]!.period.status).toBe('locked');

    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', { confirmationId: empAConf.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_PERIOD_NOT_PUBLISHED', status: 409 });
    await expect(
      o.exec(o.staffB, 'hr.self.timesheet.dispute', { confirmationId: empBConf.id, reason: 'Thử sau khi đã khóa' }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_PERIOD_NOT_PUBLISHED', status: 409 });
  });

  it('enforces optimistic snapshot/dispute concurrency guards and preserves deadline on republish (#8112)', async () => {
    const o = await seedOrg();
    const month = '2026-09';

    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-09-07',
      checkedInAt: '2026-09-07T08:00:00+07:00',
      checkedOutAt: '2026-09-07T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Ngày công ban đầu',
    });

    const pub1 = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      deadlineAt: '2026-10-02T17:00:00+07:00',
      notifyEmployees: false,
    });
    expect(pub1.period.deadlineAt).toBe('2026-10-02T10:00:00.000Z');

    // Republish omitting deadlineAt preserves the saved deadline; deadlineAt: null clears it.
    const repubKeepDeadline = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: false,
    });
    expect(repubKeepDeadline.period.deadlineAt).toBe('2026-10-02T10:00:00.000Z');

    const self1 = await o.query<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.get', { month });
    const snap1 = self1.confirmation.snapshotAt;
    const staleSnap = new Date(Date.parse(snap1) - 10_000).toISOString();

    // Stale expectedSnapshotAt is rejected before confirming.
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', {
        confirmationId: self1.confirmation.id,
        expectedSnapshotAt: staleSnap,
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_SNAPSHOT_STALE', status: 409 });

    // Matching expectedSnapshotAt confirms, and idempotent retry with matching snapshotAt succeeds.
    const confirmed1 = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.confirm', {
      confirmationId: self1.confirmation.id,
      expectedSnapshotAt: snap1,
    });
    expect(confirmed1.confirmation.status).toBe('confirmed');

    const idempotentRetry = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.confirm', {
      confirmationId: self1.confirmation.id,
      expectedSnapshotAt: snap1,
    });
    expect(idempotentRetry.confirmation.status).toBe('confirmed');

    // Already-confirmed row still rejects a mismatched expectedSnapshotAt.
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', {
        confirmationId: self1.confirmation.id,
        expectedSnapshotAt: staleSnap,
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_SNAPSHOT_STALE', status: 409 });

    // Changing attendance and republishing advances snapshotAt and resets confirmation to pending.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-09-08',
      checkedInAt: '2026-09-08T08:00:00+07:00',
      checkedOutAt: '2026-09-08T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Bổ sung ngày công 2',
    });
    const pub2 = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: false,
    });
    expect(pub2.period.deadlineAt).toBe('2026-10-02T10:00:00.000Z');
    expect(pub2.reconfirmedResetCount).toBe(1);

    const self2 = await o.query<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.get', { month });
    expect(self2.confirmation.status).toBe('pending');
    expect(self2.confirmation.snapshotAt).not.toBe(snap1);

    // Confirming with the old snapshotAt fails with 409 HR_TIMESHEET_SNAPSHOT_STALE.
    await expect(
      o.exec(o.staffA, 'hr.self.timesheet.confirm', {
        confirmationId: self2.confirmation.id,
        expectedSnapshotAt: snap1,
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_SNAPSHOT_STALE', status: 409 });

    // Dispute revision concurrency check (`expectedDisputedAt`):
    const disputed1 = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.dispute', {
      confirmationId: self2.confirmation.id,
      reason: 'Phản hồi lần 1',
    });
    const disputedAt1 = disputed1.confirmation.disputedAt!;
    await o.exec<HrTimesheetConfirmationResolveDisputeResult>(
      o.managerA,
      'hr.timesheet_confirmation.resolve_dispute',
      {
        confirmationId: self2.confirmation.id,
        expectedDisputedAt: disputedAt1,
        requireReconfirm: true,
        resolutionNote: 'Đã xem xét lần 1',
        notifyEmployee: false,
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    const disputed2 = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.dispute', {
      confirmationId: self2.confirmation.id,
      reason: 'Phản hồi lần 2 mới hơn',
    });
    const disputedAt2 = disputed2.confirmation.disputedAt!;
    expect(disputedAt2).not.toBe(disputedAt1);

    await expect(
      o.exec<HrTimesheetConfirmationResolveDisputeResult>(
        o.managerA,
        'hr.timesheet_confirmation.resolve_dispute',
        {
          confirmationId: self2.confirmation.id,
          expectedDisputedAt: disputedAt1,
          requireReconfirm: false,
          resolutionNote: 'Xử lý theo phản hồi cũ',
          notifyEmployee: false,
        },
      ),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_DISPUTE_STALE', status: 409 });

    const resolved2 = await o.exec<HrTimesheetConfirmationResolveDisputeResult>(
      o.managerA,
      'hr.timesheet_confirmation.resolve_dispute',
      {
        confirmationId: self2.confirmation.id,
        expectedDisputedAt: disputedAt2,
        requireReconfirm: true,
        resolutionNote: 'Đã cập nhật theo phản hồi lần 2',
        notifyEmployee: false,
      },
    );
    expect(resolved2.confirmation.status).toBe('pending');

    // Confirming with latest snapshotAt succeeds; clearing deadline explicitly sets null.
    const confirmed2 = await o.exec<HrSelfTimesheetItem>(o.staffA, 'hr.self.timesheet.confirm', {
      confirmationId: self2.confirmation.id,
      expectedSnapshotAt: self2.confirmation.snapshotAt,
    });
    expect(confirmed2.confirmation.status).toBe('confirmed');

    const repubClearDeadline = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      deadlineAt: null,
      notifyEmployees: false,
    });
    expect(repubClearDeadline.period.deadlineAt).toBeNull();
  });
});
