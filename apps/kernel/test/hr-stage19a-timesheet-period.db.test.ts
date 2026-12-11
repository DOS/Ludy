// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 S19-1 (#8005) DB integration tests on PostgreSQL 17:
// 1. Publish deterministic monthly attendance snapshot (`hr.timesheet_period.publish`), verify decimal metrics,
//    and optionally enqueue PDPL-safe link-only Chat notifications (`kind: 'timesheet_published'`, zero PII/notes).
// 2. Smart re-publish preserves existing `'confirmed'` confirmations when snapshot metrics did not change,
//    and resets `'confirmed'` -> `'pending'` ONLY when an attendance adjustment changes snapshot metrics.
// 3. Lock workflow (`hr.timesheet_period.lock`): refuses with `HR_TIMESHEET_LOCK_BLOCKED` when pending/disputed/
//    missing-checkout/pending-correction blockers exist unless `forceLock: true` with non-empty `lockNote`.
// 4. Reopen workflow (`hr.timesheet_period.reopen`): succeeds before payroll approval, refuses with
//    `HR_TIMESHEET_PAYROLL_FINALIZED` once `payroll_run` is approved.
// 5. Dispute resolution (`hr.timesheet_confirmation.resolve_dispute`), `hr.attendance.rollup_to_payroll` soft
//    non-blocking warning, `hr.today` open-dispute / near-deadline alerts, and PDPL employee.erase scrub.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAttendanceRollupResult,
  HrRunWritten,
  HrTimesheetConfirmationResolveDisputeResult,
  HrTimesheetPeriodGetResult,
  HrTimesheetPeriodLockResult,
  HrTimesheetPeriodPublishResult,
  HrTimesheetPeriodReopenResult,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { HrChatSaveBudget, saveHrChatChannel } from '../src/hr-chat-save.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage19aTestOnly'].join(':');

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

suite('HR Stage 19 S19-1 Timesheet Period Lifecycle & Rollup Warning (#8005)', () => {
  const store = new MemoryStore();
  const dbName = `ludy_test_hr19a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  let vault: CredentialVault;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
    vault = new CredentialVault([root]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      blobStore: store,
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
        issuer: 'hr19a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr19a.test`,
        name: null,
      });

    const owner = await makePerson('owner');
    const managerA = await makePerson('mgr-a');
    const staffA = await makePerson('staff-a');
    const staffB = await makePerson('staff-b');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Chốt công ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, managerA, staffA, staffB],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const deptA = await exec<{ departmentId?: string; id?: string }>(owner, 'hr.department.add', { name: 'Kho vận' });
    const deptB = await exec<{ departmentId?: string; id?: string }>(owner, 'hr.department.add', { name: 'Kế toán' });
    const deptAId = deptA.departmentId ?? deptA.id!;
    const deptBId = deptB.departmentId ?? deptB.id!;
    await exec(owner, 'hr.department.set_manager', { departmentId: deptAId, managerUserId: managerA });

    const empARes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn An',
      departmentId: deptAId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    const empBRes = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Thị Bình',
      departmentId: deptBId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '18000000' },
    });
    const empAId = empARes.employeeId!;
    const empBId = empBRes.employeeId!;

    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: staffA });
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: staffB });

    return { orgId, slug, owner, managerA, staffA, staffB, deptAId, deptBId, empAId, empBId, exec, query };
  }

  it('runs publish -> smart re-publish -> dispute resolve -> hr.today alerts -> rollup soft warning -> lock/reopen -> PDPL erase', async () => {
    const o = await seedOrg();
    const month = '2026-08';

    // Record 2 full attendance days for empA in August 2026.
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-08-03',
      checkedInAt: '2026-08-03T08:00:00+07:00',
      checkedOutAt: '2026-08-03T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Ngày công chuẩn 1',
    });
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-08-04',
      checkedInAt: '2026-08-04T08:00:00+07:00',
      checkedOutAt: '2026-08-04T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Ngày công chuẩn 2',
    });

    // Setup Telegram bot channel + staffA opt-in link.
    const tgFetch: typeof fetch = async (input): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true } }), { status: 200 });
      if (url.endsWith('/getChat')) return new Response(JSON.stringify({ ok: true, result: { id: -100123, type: 'supergroup' } }), { status: 200 });
      if (url.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_send_messages: true } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), { status: 200 });
    };
    const tgChannel = await saveHrChatChannel(
      { runtime: rt, broker: vault, saves: new HrChatSaveBudget(), fetch: tgFetch },
      { orgId: o.orgId, orgSlug: o.slug, actor: asUser(o.owner), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-100123' },
    );
    await o.exec(o.staffA, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '777001122',
      consentAccepted: true,
    });

    // 1. Publish period with deadline within 12h of simulated now and notifyEmployees: true.
    const pub1 = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      deadlineAt: '2026-09-01T10:00:00+07:00',
      notifyEmployees: true,
    });
    expect(pub1.period.status).toBe('published');
    expect(pub1.snapshotCreatedCount).toBe(2);
    expect(pub1.queuedChatCount).toBe(1);
    expect(pub1.deduplicatedChatCount).toBe(0);
    expect(pub1.skippedNoOptInCount).toBe(1);
    expect(pub1.counts).toEqual({ total: 2, pending: 2, confirmed: 0, disputed: 0, resolved: 0 });

    // Verify PDPL-safe link-only chat_delivery payload.
    const pubDelivery = (
      await adminPool.query<{ kind: string; deep_link_path: string; summary_meta: Record<string, unknown> }>(
        `SELECT kind, deep_link_path, summary_meta FROM ludy_hr.chat_delivery WHERE org_id = $1 AND kind = 'timesheet_published'`,
        [o.orgId],
      )
    ).rows[0]!;
    expect(pubDelivery.deep_link_path).toBe(`/o/${o.slug}/hr/my?timesheetPeriodId=${pub1.period.id}`);
    expect(JSON.stringify(pubDelivery.summary_meta)).not.toContain('Nguyễn Văn An');
    expect(JSON.stringify(pubDelivery.summary_meta)).not.toContain('15000000');

    // Duplicate publish with notifyEmployees: true deduplicates chat delivery and makes 0 changes.
    const pubDup = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: true,
    });
    expect(pubDup.snapshotUnchangedCount).toBe(2);
    expect(pubDup.queuedChatCount).toBe(0);
    expect(pubDup.deduplicatedChatCount).toBe(1);

    // 2. Verify hr.timesheet_period.get for owner vs L1 manager (scoped to deptA only).
    const getOwner = await o.query<HrTimesheetPeriodGetResult>(o.owner, 'hr.timesheet_period.get', { month });
    expect(getOwner.rows).toHaveLength(2);
    const empAConf = getOwner.rows.find((r) => r.employeeId === o.empAId)!;
    const empBConf = getOwner.rows.find((r) => r.employeeId === o.empBId)!;
    expect(empAConf.workedDays).toBe('2.00');
    expect(empAConf.workedHours).toBe('16.00');

    const getL1 = await o.query<HrTimesheetPeriodGetResult>(o.managerA, 'hr.timesheet_period.get', { month });
    expect(getL1.rows.map((r) => r.employeeId)).toEqual([o.empAId]);
    expect(getL1.counts.total).toBe(1);

    // 3. Employee A confirms, Employee B disputes (via user-context RLS confirmation path).
    const cClient = await appPool.connect();
    try {
      await cClient.query('BEGIN');
      await enterUser(cClient, o.staffA, o.orgId);
      await cClient.query(
        `UPDATE ludy_hr.timesheet_confirmation SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2 WHERE org_id = $1 AND id = $3`,
        [o.orgId, o.staffA, empAConf.id],
      );
      await cClient.query('COMMIT');

      await cClient.query('BEGIN');
      await enterUser(cClient, o.staffB, o.orgId);
      await cClient.query(
        `UPDATE ludy_hr.timesheet_confirmation SET status = 'disputed', disputed_at = now(), dispute_reason = 'Thiếu 1 ngày phép năm' WHERE org_id = $1 AND id = $2`,
        [o.orgId, empBConf.id],
      );
      await cClient.query('COMMIT');
    } finally {
      cClient.release();
    }

    // 4. Smart re-publish with NO attendance change preserves empA 'confirmed'!
    const pubUnchanged = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: false,
    });
    expect(pubUnchanged.snapshotUnchangedCount).toBe(2);
    expect(pubUnchanged.reconfirmedResetCount).toBe(0);
    expect(pubUnchanged.counts.confirmed).toBe(1);
    expect(pubUnchanged.counts.disputed).toBe(1);

    // Add 3rd attendance day for empA -> re-publish resets ONLY empA from 'confirmed' to 'pending'!
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-08-05',
      checkedInAt: '2026-08-05T08:00:00+07:00',
      checkedOutAt: '2026-08-05T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Bổ sung ngày công 3',
    });
    const pubChanged = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: false,
    });
    expect(pubChanged.snapshotUpdatedCount).toBe(1);
    expect(pubChanged.snapshotUnchangedCount).toBe(1);
    expect(pubChanged.reconfirmedResetCount).toBe(1);
    expect(pubChanged.counts).toEqual({ total: 2, pending: 1, confirmed: 0, disputed: 1, resolved: 0 });

    // 5. Check hr.today alerts (disputed > 0 + unconfirmed within 24h of deadline) & payroll soft warning.
    const todayNear = await o.query<TodayItem[]>(o.owner, 'hr.today', {
      now: '2026-09-01T02:00:00+07:00',
    });
    expect(todayNear.some((item) => item.id === 'timesheet-disputes-open' && item.severity === 'block' && item.count === 1)).toBe(true);
    expect(todayNear.some((item) => item.id === 'timesheet-unconfirmed-deadline' && item.severity === 'warn' && item.count === 1)).toBe(true);

    const runOpen = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month });
    const rollupWarn = await o.exec<HrAttendanceRollupResult>(o.owner, 'hr.attendance.rollup_to_payroll', {
      runId: runOpen.runId,
    });
    expect(rollupWarn.timesheetPeriod?.status).toBe('published');
    expect(rollupWarn.timesheetPeriod?.unconfirmedCount).toBe(1);
    expect(rollupWarn.timesheetPeriod?.disputedCount).toBe(1);
    expect(rollupWarn.timesheetPeriod?.warningMessage).toContain('chưa khóa');

    // 6. Lock fails without forceLock while unconfirmed & disputed exist, then succeeds with forceLock + lockNote.
    await expect(
      o.exec(o.owner, 'hr.timesheet_period.lock', { periodId: pub1.period.id }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_LOCK_BLOCKED', status: 409 });

    // 7. Resolve empB dispute cleanly before testing resolve -> re-publish / lock -> reopen.
    const resolved = await o.exec<HrTimesheetConfirmationResolveDisputeResult>(
      o.owner,
      'hr.timesheet_confirmation.resolve_dispute',
      {
        confirmationId: empBConf.id,
        requireReconfirm: false,
        resolutionNote: 'Đã rà soát phép năm của nhân viên',
        notifyEmployee: true,
      },
    );
    expect(resolved.confirmation.status).toBe('resolved');
    expect(resolved.confirmation.resolutionNote).toBe('Đã rà soát phép năm của nhân viên');
    expect(resolved.skippedNoOptInCount).toBe(1); // staffB has no telegram opt-in

    // Force lock with valid lockNote (still 1 pending confirmation for empA).
    const locked = await o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
      periodId: pub1.period.id,
      forceLock: true,
      lockNote: 'Chốt gấp phục vụ kỳ chi lương tháng 8',
    });
    expect(locked.period.status).toBe('locked');
    expect(locked.period.lockNote).toBe('Chốt gấp phục vụ kỳ chi lương tháng 8');

    // Reopen works while payroll run is draft, and refuses once payroll run is approved.
    const reopened = await o.exec<HrTimesheetPeriodReopenResult>(o.owner, 'hr.timesheet_period.reopen', {
      periodId: pub1.period.id,
      reopenReason: 'Bổ sung xác nhận cho nhân viên A',
    });
    expect(reopened.period.status).toBe('published');
    expect(reopened.period.reopenReason).toBe('Bổ sung xác nhận cho nhân viên A');

    // Re-publish after attendance change resets a 'resolved' row back to 'pending' (empA disputed -> resolved -> adjusted -> re-published).
    const cResolved = await appPool.connect();
    try {
      await cResolved.query('BEGIN');
      await enterUser(cResolved, o.staffA, o.orgId);
      await cResolved.query(
        `UPDATE ludy_hr.timesheet_confirmation SET status = 'disputed', disputed_at = now(), dispute_reason = 'Kiểm tra lại công ngày 5' WHERE org_id = $1 AND id = $2`,
        [o.orgId, empAConf.id],
      );
      await cResolved.query('COMMIT');
    } finally {
      cResolved.release();
    }
    await o.exec<HrTimesheetConfirmationResolveDisputeResult>(o.owner, 'hr.timesheet_confirmation.resolve_dispute', {
      confirmationId: empAConf.id,
      requireReconfirm: false,
      resolutionNote: 'Đã rà soát ngày công 5',
      notifyEmployee: false,
    });
    await o.exec(o.owner, 'hr.attendance.adjust', {
      employeeId: o.empAId,
      workDate: '2026-08-06',
      checkedInAt: '2026-08-06T08:00:00+07:00',
      checkedOutAt: '2026-08-06T17:30:00+07:00',
      workedMinutes: 480,
      status: 'present',
      note: 'Bổ sung ngày công 4',
    });
    const pubResetResolved = await o.exec<HrTimesheetPeriodPublishResult>(o.owner, 'hr.timesheet_period.publish', {
      month,
      notifyEmployees: false,
    });
    expect(pubResetResolved.reconfirmedResetCount).toBe(1);
    expect(pubResetResolved.counts).toEqual({ total: 2, pending: 1, confirmed: 0, disputed: 0, resolved: 1 });

    // Lock again cleanly and test PDPL employee.erase clearing dispute_reason/resolution_note.
    await o.exec<HrTimesheetPeriodLockResult>(o.owner, 'hr.timesheet_period.lock', {
      periodId: pub1.period.id,
      forceLock: true,
      lockNote: 'Chốt lần 2 trước khi duyệt lương',
    });

    // Approve payroll run -> reopen must fail with HR_TIMESHEET_PAYROLL_FINALIZED.
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: runOpen.runId });
    const sheet = await o.query<{ fingerprint: string }>(o.owner, 'hr.payroll.run.sheet', { runId: runOpen.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: runOpen.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await expect(
      o.exec(o.owner, 'hr.timesheet_period.reopen', {
        periodId: pub1.period.id,
        reopenReason: 'Thử mở lại sau khi đã duyệt lương',
      }),
    ).rejects.toMatchObject({ code: 'HR_TIMESHEET_PAYROLL_FINALIZED', status: 409 });

    // PDPL erase empB clears dispute_reason and resolution_note on timesheet_confirmation.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: o.empBId, endedOn: '2026-08-31' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.empBId],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: o.empBId }, asMfa(o.owner));
    const afterErase = (
      await adminPool.query<{ dispute_reason: string | null; resolution_note: string | null }>(
        `SELECT dispute_reason, resolution_note FROM ludy_hr.timesheet_confirmation WHERE org_id = $1 AND id = $2`,
        [o.orgId, empBConf.id],
      )
    ).rows[0]!;
    expect(afterErase).toEqual({ dispute_reason: null, resolution_note: null });
  });
});
