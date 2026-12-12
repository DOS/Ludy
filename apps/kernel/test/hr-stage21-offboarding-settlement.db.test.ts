// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 21 S21-2 (#8268):
// 1. Pre-exit readiness blocker counts (unreturned assets, pending leave, pending attendance corrections,
//    unconfirmed/disputed timesheets, open salary advances + decimal total) + draft payroll detection.
// 2. PDPL-safe link-only Zalo OA / Telegram clearance reminder (`hr.offboarding.clearance_remind`):
//    0 blockers no-op, /hr/my & /hr/employees deep links, zero PII/salary amounts, daily deduplication.
// 3. Final settlement sync into draft payroll (`hr.offboarding.sync_final_settlement`):
//    idempotent allowance upsert without duplication, decimal math & BHXH exclusion (`namedInContract: false`),
//    409 on missing/approved/paid payroll run, cross-tenant 404, member 403, le_scope 403, erased 409.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  formatHrChatNotificationText,
  zHrPayrollInputs,
  type HrAssetWriteResult,
  type HrOffboardingChecklistView,
  type HrOffboardingClearanceRemindResult,
  type HrOffboardingSyncSettlementResult,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfAdvanceSubmitResult,
  type HrSelfLeaveSubmitResult,
  type HrTimesheetPeriodPublishResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { HrChatSaveBudget, saveHrChatChannel } from '../src/hr-chat-save.ts';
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

const TG_BOT_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage15TestOnly'].join(':');
const ZALO_OA_TOKEN = ['zaloOaTestToken', 'Stage21Only', '000111222'].join('_');

suite('HR Stage 21 S21-2 offboarding pre-exit readiness, chat clearance & final payroll sync (#8268)', () => {
  const dbName = `ludy_test_hr_s21_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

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
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hrs21_2', subject: `${role}-${tag}`, email: `${role}-${tag}@hrs21.test`, name });

    const owner = await person('owner', 'Chủ Doanh Nghiệp S21');
    const admin = await person('admin', 'Nhân Sự S21');
    const staff1 = await person('staff1', 'Nguyễn Văn Bình');
    const staff2 = await person('staff2', 'Trần Thị Mai');
    const viewer = await person('viewer', 'Người Xem S21');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 21 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staff1, staff2, viewer],
    );

    const exec = <O = unknown>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: UserActor = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O = unknown>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const emp1 = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Nguyễn Văn Bình',
          employment: {
            effectiveFrom: '2024-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '15600000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: emp1, userId: staff1 }, asMfa(owner));

    const emp2 = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Trần Thị Mai',
          employment: {
            effectiveFrom: '2026-06-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '12000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: emp2, userId: staff2 }, asMfa(owner));

    return { orgId, slug, owner, admin, staff1, staff2, viewer, emp1, emp2, exec, query };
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

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });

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
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const baseClient = new pg.Client({ connectionString: ADMIN });
    await baseClient.connect();
    await baseClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await baseClient.end();
  });

  it('tracks pre-exit blockers, sends PDPL-safe link-only chat reminders with dedupe, and syncs settlement idempotently to draft payroll', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();
    const exitDate = '2026-12-31';
    const exitMonth = '2026-12';

    // 0. Clean employee with 0 blockers: clearance_remind returns 0s cleanly and queues nothing.
    const cleanChecklist = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: o1.emp2,
      endedOn: exitDate,
    });
    expect(cleanChecklist.preExitReadiness).toEqual({
      unreturnedAssetsCount: 0,
      pendingLeaveRequestsCount: 0,
      pendingAttendanceCorrectionsCount: 0,
      unconfirmedTimesheetsCount: 0,
      openSalaryAdvancesCount: 0,
      openSalaryAdvanceAmount: '0',
      blockingItemsCount: 0,
      draftPayroll: null,
    });

    const zeroRemind = await o1.exec<HrOffboardingClearanceRemindResult>(
      o1.admin,
      'hr.offboarding.clearance_remind',
      { employeeId: o1.emp2, targets: 'both' },
    );
    expect(zeroRemind).toEqual({
      employeeId: o1.emp2,
      blockingItemsCount: 0,
      queuedCount: 0,
      deduplicatedCount: 0,
      skippedNoOptInCount: 0,
    });

    // 1. Seed all 5 pre-exit blockers for emp1:
    // (a) Unreturned assigned asset
    await o1.exec<HrAssetWriteResult>(o1.admin, 'hr.assets.assign', {
      employeeId: o1.emp1,
      assetCode: 'TS-LAP-21',
      assetName: 'ThinkPad X1 Carbon',
      handedOverOn: '2025-03-01',
    });

    // (b) Pending leave request
    const leaveReq = await o1.exec<HrSelfLeaveSubmitResult>(o1.staff1, 'hr.self.leave.request_submit', {
      startOn: '2026-12-21',
      endOn: '2026-12-21',
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ phép cuối năm',
    });
    expect(['pending_l1', 'pending_final']).toContain(leaveReq.status);

    // (c) Pending attendance correction request
    await o1.exec(o1.staff1, 'hr.self.attendance.corrections.submit', {
      attendanceDate: '2026-12-10',
      kind: 'missed_checkout',
      requestedCheckOut: '2026-12-10T17:30:00+07:00',
      reason: 'Quên chấm công ra ca',
    });

    // (d) Unconfirmed timesheet (published unlocked period)
    await o1.exec<HrTimesheetPeriodPublishResult>(o1.owner, 'hr.timesheet_period.publish', {
      month: '2026-11',
      notifyEmployees: false,
    });

    // (e) Open salary advance request (not linked to a payroll run yet)
    const advReq = await o1.exec<HrSelfAdvanceSubmitResult>(o1.staff1, 'hr.self.salary_advance.submit', {
      month: exitMonth,
      amount: '2500000',
      reason: 'Tạm ứng chi phí gia đình',
    });
    expect(['pending_l1', 'pending_final']).toContain(advReq.status);

    // Also verify non-draft/missing draft payroll refuses 409 before opening draft run.
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.sync_final_settlement', {
        employeeId: o1.emp1,
        endedOn: exitDate,
      }),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_DRAFT_PAYROLL_REQUIRED', status: 409 });

    // Open draft payroll run for 2026-12.
    const draftRun = await o1.exec<HrRunWritten>(o1.owner, 'hr.payroll.run.open', { month: exitMonth });

    const blockedChecklist = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: o1.emp1,
      endedOn: exitDate,
    });
    expect(blockedChecklist.preExitReadiness.unreturnedAssetsCount).toBe(1);
    expect(blockedChecklist.preExitReadiness.pendingLeaveRequestsCount).toBe(1);
    expect(blockedChecklist.preExitReadiness.pendingAttendanceCorrectionsCount).toBe(1);
    expect(blockedChecklist.preExitReadiness.unconfirmedTimesheetsCount).toBe(1);
    expect(blockedChecklist.preExitReadiness.openSalaryAdvancesCount).toBe(1);
    expect(blockedChecklist.preExitReadiness.openSalaryAdvanceAmount).toBe('2500000');
    expect(blockedChecklist.preExitReadiness.blockingItemsCount).toBe(5);
    expect(blockedChecklist.preExitReadiness.draftPayroll).toMatchObject({
      payrollId: draftRun.runId,
      month: exitMonth,
      status: 'draft',
    });
    expect(blockedChecklist.preExitReadiness.draftPayroll?.lineId).toBeTruthy();

    // 2. Clearance remind before opt-in skips employee target cleanly.
    const preOptInRemind = await o1.exec<HrOffboardingClearanceRemindResult>(
      o1.admin,
      'hr.offboarding.clearance_remind',
      { employeeId: o1.emp1, targets: 'both' },
    );
    expect(preOptInRemind).toEqual({
      employeeId: o1.emp1,
      blockingItemsCount: 5,
      queuedCount: 0,
      deduplicatedCount: 0,
      skippedNoOptInCount: 2,
    });

    // Configure Telegram channel + opt-in staff1.
    const tgFetch: typeof fetch = async (input): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_s21_bot' } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -100777, type: 'supergroup', title: 'HR Ops' } }), { status: 200 });
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_send_messages: true } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
    };
    const tgChannel = await saveHrChatChannel(
      { runtime: rt, broker: vault, saves: new HrChatSaveBudget(), fetch: tgFetch },
      { orgId: o1.orgId, orgSlug: o1.slug, actor: asUser(o1.owner), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_BOT_TOKEN, chatId: '-100777' },
    );
    await o1.exec(o1.staff1, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '888001122',
      consentAccepted: true,
    });

    const remind1 = await o1.exec<HrOffboardingClearanceRemindResult>(
      o1.admin,
      'hr.offboarding.clearance_remind',
      { employeeId: o1.emp1, targets: 'both' },
    );
    expect(remind1).toEqual({
      employeeId: o1.emp1,
      blockingItemsCount: 5,
      queuedCount: 2,
      deduplicatedCount: 0,
      skippedNoOptInCount: 0,
    });

    // Verify PDPL-safe link-only chat_delivery rows (no employee name, no advance/salary/severance numbers).
    const deliveries = (
      await adminPool.query<{
        recipient_user_id: string | null;
        kind: string;
        deep_link_path: string;
        summary_meta: Record<string, unknown>;
      }>(
        `SELECT recipient_user_id, kind, deep_link_path, summary_meta
           FROM ludy_hr.chat_delivery
          WHERE org_id = $1 AND kind = 'offboarding_clearance_reminder'
          ORDER BY recipient_user_id NULLS LAST`,
        [o1.orgId],
      )
    ).rows;
    expect(deliveries).toHaveLength(2);
    const hrDelivery = deliveries.find((d) => d.recipient_user_id === null)!;
    const empDelivery = deliveries.find((d) => d.recipient_user_id === o1.staff1)!;
    expect(empDelivery.deep_link_path).toBe(`/o/${o1.slug}/hr/my`);
    expect(hrDelivery.deep_link_path).toBe(`/o/${o1.slug}/hr/employees?employeeId=${o1.emp1}`);
    const serializedAll = JSON.stringify(deliveries);
    expect(serializedAll).not.toContain('Nguyễn Văn Bình');
    expect(serializedAll).not.toContain('2500000');
    expect(serializedAll).not.toContain('15600000');
    expect(
      formatHrChatNotificationText({
        lang: 'en',
        kind: 'offboarding_clearance_reminder',
        summaryMeta: {},
        deepLinkUrl: 'https://ludy.vn/hr/my',
      }),
    ).toContain('offboarding clearance');

    // Duplicate click on the same day deduplicates cleanly.
    const remindDup = await o1.exec<HrOffboardingClearanceRemindResult>(
      o1.admin,
      'hr.offboarding.clearance_remind',
      { employeeId: o1.emp1, targets: 'both' },
    );
    expect(remindDup).toEqual({
      employeeId: o1.emp1,
      blockingItemsCount: 5,
      queuedCount: 0,
      deduplicatedCount: 2,
      skippedNoOptInCount: 0,
    });

    // Also test Zalo OA opt-in route cleanly on o2.
    const zaloFetch: typeof fetch = async (): Promise<Response> =>
      new Response(JSON.stringify({ error: 0, data: { oa_id: '579745863508352884', name: 'Ludy Test OA' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const zaloChannel = await saveHrChatChannel(
      { runtime: rt, broker: vault, saves: new HrChatSaveBudget(), fetch: zaloFetch },
      { orgId: o2.orgId, orgSlug: o2.slug, actor: asUser(o2.owner), role: 'owner' },
      { kind: 'zalo_oa', label: 'HR Zalo OA', oaAccessToken: ZALO_OA_TOKEN, oaId: '579745863508352884' },
    );
    await o2.exec(o2.staff1, 'hr.self.chat_link.save', {
      channelId: zaloChannel.id,
      externalChatId: 'zalo-follower-2101',
      consentAccepted: true,
    });
    await o2.exec<HrAssetWriteResult>(o2.admin, 'hr.assets.assign', {
      employeeId: o2.emp1,
      assetCode: 'TS-ZALO-01',
      assetName: 'Zalo OA Asset',
      handedOverOn: '2026-01-01',
    });
    const zaloRemind = await o2.exec<HrOffboardingClearanceRemindResult>(
      o2.admin,
      'hr.offboarding.clearance_remind',
      { employeeId: o2.emp1, targets: 'employee' },
    );
    expect(zaloRemind.queuedCount).toBe(1);

    // 3. Final settlement sync into draft payroll run with mid-month exit (daysNotEmployed = 13):
    // verifies zero proration, zero BHXH impact, PIT applied to leave payout only (0 PIT on severance),
    // untouched allowances, and idempotent re-sync.
    const sheetInit = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineInit = sheetInit.lines.find((l) => l.employeeId === o1.emp1)!;
    await o1.exec(o1.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineInit.id,
      inputs: {
        daysNotEmployed: '13',
      },
    });

    const sheetBefore = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineBefore = sheetBefore.lines.find((l) => l.employeeId === o1.emp1)!;
    const beforeAllowances = zHrPayrollInputs.parse(lineBefore.inputs).allowances;

    const sync1 = await o1.exec<HrOffboardingSyncSettlementResult>(
      o1.admin,
      'hr.offboarding.sync_final_settlement',
      {
        employeeId: o1.emp1,
        endedOn: exitDate,
        includeUnusedLeave: true,
        includeSeverance: true,
      },
    );
    expect(sync1.employeeId).toBe(o1.emp1);
    expect(sync1.payrollRunId).toBe(draftRun.runId);
    expect(sync1.month).toBe(exitMonth);
    expect(sync1.lineId).toBe(lineBefore.id);
    expect(sync1.syncedUnusedLeaveAmount).toBe(blockedChecklist.settlement.estimatedLeavePayoutAmount);
    expect(sync1.syncedSeveranceAmount).toBe(blockedChecklist.settlement.severanceAmount);
    expect(sync1.syncedTotalAmount).toBe(
      toMoney(money(sync1.syncedUnusedLeaveAmount).plus(money(sync1.syncedSeveranceAmount))),
    );
    expect(money(sync1.syncedTotalAmount).gt(0)).toBe(true);

    const sheetAfter1 = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineAfter1 = sheetAfter1.lines.find((l) => l.employeeId === o1.emp1)!;
    // Exact zero proration even with daysNotEmployed = 13!
    expect(toMoney(money(lineAfter1.figures!.gross).minus(money(lineBefore.figures!.gross)))).toBe(
      sync1.syncedTotalAmount,
    );
    // Statutory severance is PIT-exempt under Circular 111 Art. 2(2)(b.6), so taxableIncome rises by leave payout ONLY!
    expect(toMoney(money(lineAfter1.figures!.taxableIncome).minus(money(lineBefore.figures!.taxableIncome)))).toBe(
      sync1.syncedUnusedLeaveAmount,
    );
    // Both payouts stay outside BHXH insurable base.
    expect(lineAfter1.figures!.employeeInsurance).toBe(lineBefore.figures!.employeeInsurance);

    const parsedAfter1 = zHrPayrollInputs.parse(lineAfter1.inputs);
    expect(parsedAfter1.allowances).toEqual(beforeAllowances);
    expect(parsedAfter1.offboardingLeavePayout).toBe(sync1.syncedUnusedLeaveAmount);
    expect(parsedAfter1.offboardingSeverance).toBe(sync1.syncedSeveranceAmount);
    expect(lineAfter1.breakdown).toMatchObject({
      pay: {
        offboardingLeavePayout: sync1.syncedUnusedLeaveAmount,
        offboardingSeverance: sync1.syncedSeveranceAmount,
      },
      tax: {
        exemptOffboardingSeverance: sync1.syncedSeveranceAmount,
      },
    });

    // Editing another field via hr.payroll.line.inputs.set preserves synced offboarding settlement fields.
    await o1.exec(o1.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineBefore.id,
      inputs: {
        daysNotEmployed: '13',
        bonus: '500000',
      },
    });
    const sheetAfterEdit = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const parsedAfterEdit = zHrPayrollInputs.parse(
      sheetAfterEdit.lines.find((l) => l.employeeId === o1.emp1)!.inputs,
    );
    expect(parsedAfterEdit.bonus).toBe('500000');
    expect(parsedAfterEdit.offboardingLeavePayout).toBe(sync1.syncedUnusedLeaveAmount);
    expect(parsedAfterEdit.offboardingSeverance).toBe(sync1.syncedSeveranceAmount);

    // Repeat sync must be idempotent without duplicating allowances or drifting totals.
    const sync2 = await o1.exec<HrOffboardingSyncSettlementResult>(
      o1.admin,
      'hr.offboarding.sync_final_settlement',
      {
        employeeId: o1.emp1,
        payrollRunId: draftRun.runId,
        endedOn: exitDate,
        includeUnusedLeave: true,
        includeSeverance: true,
      },
    );
    expect(sync2.syncedTotalAmount).toBe(sync1.syncedTotalAmount);

    const sheetAfter2 = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineAfter2 = sheetAfter2.lines.find((l) => l.employeeId === o1.emp1)!;
    const parsedAfter2 = zHrPayrollInputs.parse(lineAfter2.inputs);
    expect(parsedAfter2.allowances).toEqual(beforeAllowances);
    expect(parsedAfter2.offboardingLeavePayout).toBe(sync1.syncedUnusedLeaveAmount);
    expect(parsedAfter2.offboardingSeverance).toBe(sync1.syncedSeveranceAmount);

    // Recalculate run preserves synced offboarding payouts.
    await o1.exec(o1.owner, 'hr.payroll.run.recalculate', { runId: draftRun.runId });
    const sheetAfterRecalc = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineAfterRecalc = sheetAfterRecalc.lines.find((l) => l.employeeId === o1.emp1)!;
    expect(lineAfterRecalc.figures!.gross).toBe(lineAfter2.figures!.gross);

    // Explicit payrollRunId whose month differs from endedOn month rejects 409 HR_OFFBOARDING_PAYROLL_MONTH_MISMATCH.
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.sync_final_settlement', {
        employeeId: o1.emp1,
        payrollRunId: draftRun.runId,
        endedOn: '2026-11-30',
      }),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_PAYROLL_MONTH_MISMATCH', status: 409 });

    // Re-syncing with includeSeverance: false clears severance and exemptOffboardingSeverance cleanly.
    const syncLeaveOnly = await o1.exec<HrOffboardingSyncSettlementResult>(
      o1.admin,
      'hr.offboarding.sync_final_settlement',
      {
        employeeId: o1.emp1,
        payrollRunId: draftRun.runId,
        endedOn: exitDate,
        includeUnusedLeave: true,
        includeSeverance: false,
      },
    );
    expect(syncLeaveOnly.syncedSeveranceAmount).toBe('0');
    expect(syncLeaveOnly.syncedTotalAmount).toBe(sync1.syncedUnusedLeaveAmount);
    const sheetLeaveOnly = await o1.query<HrRunSheet>(o1.owner, 'hr.payroll.run.sheet', { runId: draftRun.runId });
    const lineLeaveOnly = sheetLeaveOnly.lines.find((l) => l.employeeId === o1.emp1)!;
    const parsedLeaveOnly = zHrPayrollInputs.parse(lineLeaveOnly.inputs);
    expect(parsedLeaveOnly.offboardingLeavePayout).toBe(sync1.syncedUnusedLeaveAmount);
    expect(parsedLeaveOnly.offboardingSeverance).toBe('0');
    expect('offboardingSeverance' in (lineLeaveOnly.breakdown as { pay: Record<string, unknown> }).pay).toBe(false);
    expect(
      'exemptOffboardingSeverance' in (lineLeaveOnly.breakdown as { tax: Record<string, unknown> }).tax,
    ).toBe(false);

    // Approve payroll run (R3 MFA):
    // - pre_exit_readiness.draftPayroll becomes null
    // - explicit non-draft payrollRunId refuses 409 HR_RUN_NOT_DRAFT
    // - omitted payrollRunId refuses 409 HR_OFFBOARDING_DRAFT_PAYROLL_REQUIRED
    await o1.exec(
      o1.owner,
      'hr.payroll.run.approve',
      { runId: draftRun.runId, fingerprint: sheetLeaveOnly.fingerprint, acceptFlags: true },
      asMfa(o1.owner),
    );
    const checklistAfterApprove = await o1.query<HrOffboardingChecklistView>(o1.admin, 'hr.offboarding.checklist', {
      employeeId: o1.emp1,
      endedOn: exitDate,
    });
    expect(checklistAfterApprove.preExitReadiness.draftPayroll).toBeNull();
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.sync_final_settlement', {
        employeeId: o1.emp1,
        payrollRunId: draftRun.runId,
        endedOn: exitDate,
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.sync_final_settlement', {
        employeeId: o1.emp1,
        endedOn: exitDate,
      }),
    ).rejects.toMatchObject({ code: 'HR_OFFBOARDING_DRAFT_PAYROLL_REQUIRED', status: 409 });

    // 4. RBAC (member/viewer 403), cross-tenant 404, le_scope 403, erased 409.
    for (const denied of [o1.staff1, o1.viewer]) {
      await expect(
        o1.exec(denied, 'hr.offboarding.clearance_remind', { employeeId: o1.emp1, targets: 'both' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o1.exec(denied, 'hr.offboarding.sync_final_settlement', { employeeId: o1.emp1, endedOn: exitDate }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      o2.exec(o2.admin, 'hr.offboarding.clearance_remind', { employeeId: o1.emp1, targets: 'both' }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_NOT_FOUND', status: 404 });
    await expect(
      o2.exec(o2.admin, 'hr.offboarding.sync_final_settlement', { employeeId: o1.emp1, endedOn: exitDate }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_NOT_FOUND', status: 404 });

    // Entity-scoped user assigned only to secondLeId is rejected with 403 FORBIDDEN on emp1 (default entity).
    const secondLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh S21', 'branch', $2) RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;
    const scopedUser = await upsertIdentity(createDb(appPool), {
      issuer: 'hrs21_2',
      subject: `scoped-${randomUUID().slice(0, 8)}`,
      email: `scoped-${randomUUID().slice(0, 8)}@hrs21.test`,
      name: 'Scoped Branch User S21',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o1.orgId, scopedUser],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [o1.orgId, scopedUser, secondLeId, o1.owner],
    );
    await expect(
      o1.exec(scopedUser, 'hr.offboarding.clearance_remind', { employeeId: o1.emp1, targets: 'both' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o1.exec(scopedUser, 'hr.offboarding.sync_final_settlement', { employeeId: o1.emp1, endedOn: exitDate }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Erased employee returns 409 HR_EMPLOYEE_ERASED (end employment first and set erased_at past 10-year retention guard).
    await o1.exec(
      o1.owner,
      'hr.payroll.employee.end',
      { employeeId: o1.emp2, endedOn: exitDate },
      asMfa(o1.owner),
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = '2040-01-01T00:00:00Z' WHERE org_id = $1 AND id = $2`,
      [o1.orgId, o1.emp2],
    );
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.clearance_remind', { employeeId: o1.emp2, targets: 'both' }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED', status: 409 });
    await expect(
      o1.exec(o1.admin, 'hr.offboarding.sync_final_settlement', { employeeId: o1.emp2, endedOn: exitDate }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED', status: 409 });
  });
});
