// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 S18-2 DB integration tests (#7865) on real PostgreSQL 17:
// 1. RBAC, L1 department scoping, org-wide slots, and cross-org isolation.
// 2. Self-service open slot filtering & eligibility (`short_rest` < 12h, `approved_leave`, `already_assigned`, `public_holiday`).
// 3. Submit -> cancel -> resubmit -> manager approve creates `'published'` `shift_assignment`,
//    auto-fills capacity (`slots_needed = 1`), auto-rejects competing pending claim (`slot_filled`),
//    close slot auto-rejects pending (`slot_closed`), and queues PDPL-safe `'open_shift_decision'` chat notices.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrSelfShiftOpenClaimResult,
  HrSelfShiftOpenSlotListResult,
  HrSelfShiftsResult,
  HrShiftAssignmentView,
  HrShiftOpenClaimDecisionResult,
  HrShiftOpenClaimListResult,
  HrShiftOpenSlotListResult,
  HrShiftOpenSlotView,
  HrShiftTemplateSeedResult,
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
import { runHrChatJob } from '../src/hr-chat-job.ts';
import { HrChatSaveBudget, saveHrChatChannel } from '../src/hr-chat-save.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage18bTestOnly'].join(':');

suite('HR Stage 18 S18-2 Open Shifts & Bidding (#7865)', () => {
  const dbName = `ludy_test_hr18b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([root]);
  const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg(label: string) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr18b',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr18b.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const manager = await person('manager', 'Trưởng Bộ Phận A');
    const otherMgr = await person('othermgr', 'Trưởng Bộ Phận B');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const staffC = await person('staffc', 'Lê Thị Cúc');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 18B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'viewer')`,
      [orgId, admin, manager, otherMgr, staffA, staffB, staffC, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, slug, owner, admin, manager, otherMgr, staffA, staffB, staffC, viewer, exec, query };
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    rt = new Runtime(createDb(appPool), rtOpts).register(defs);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register(defs);
  });

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('enforces RBAC, dept scope, 12h short-rest/leave eligibility, capacity auto-fill, and PDPL chat notices', async () => {
    const o = await setupOrg('main');
    const orgB = await setupOrg('other');

    const { departmentId: deptA } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Cửa hàng Quận 1',
      payFunction: 'sales',
    });
    const { departmentId: deptB } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kho Quận 7',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptA, managerUserId: o.manager });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptB, managerUserId: o.otherMgr });

    const { employeeId: empA } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Văn An',
        departmentId: deptA,
        jobTitle: 'Nhân viên bán hàng',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empA, userId: o.staffA }, asMfa(o.owner));

    const { employeeId: empB } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Trần Thị Bình',
        departmentId: deptA,
        jobTitle: 'Thu ngân',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empB, userId: o.staffB }, asMfa(o.owner));

    const { employeeId: empC } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Lê Thị Cúc',
        departmentId: deptB,
        jobTitle: 'Thủ kho',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empC, userId: o.staffC }, asMfa(o.owner));

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const tplSang = seeded.templates.find((t) => t.code === 'CA_SANG')!; // 06:00 - 14:00
    const tplChieu = seeded.templates.find((t) => t.code === 'CA_CHIEU')!; // 14:00 - 22:00

    // Week 2027-04-19..2027-04-25
    // Assign empA CA_CHIEU on 2027-04-19 (Mon, ends 22:00) -> CA_SANG on 2027-04-20 (Tue, starts 06:00) has 8h rest (< 12h)
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empA!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-19',
      publishStatus: 'published',
    });

    // Assign empB CA_SANG on 2027-04-21 (Wed) -> already_assigned on 2027-04-21
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empB!,
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-21',
      publishStatus: 'published',
    });

    // Approved leave for empA on 2027-04-22 (Thu)
    const leaveReq = await o.exec<{ requestId: string }>(o.staffA, 'hr.self.leave.request_submit', {
      kind: 'annual_leave',
      startOn: '2027-04-22',
      endOn: '2027-04-22',
      days: '1',
      reason: 'Nghỉ phép',
    });
    await o.exec(o.manager, 'hr.leave_request.approve_l1', { requestId: leaveReq.requestId });
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: leaveReq.requestId }, asMfa(o.owner));

    // RBAC & L1 department scope checks
    await expect(
      o.exec(o.staffA, 'hr.shift.open_slot.create', {
        shiftTemplateId: tplSang.id,
        workDate: '2027-04-20',
        departmentId: deptA,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      o.exec(o.viewer, 'hr.shift.open_slot.create', {
        shiftTemplateId: tplSang.id,
        workDate: '2027-04-20',
        departmentId: deptA,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      o.exec(o.otherMgr, 'hr.shift.open_slot.create', {
        shiftTemplateId: tplSang.id,
        workDate: '2027-04-20',
        departmentId: deptA,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Create open slots:
    // 1) Tue 2027-04-20 CA_SANG in deptA (empA has short_rest < 12h; empB is eligible)
    const slotTue = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-20',
      departmentId: deptA,
      slotsNeeded: 1,
      note: 'Bổ sung ca sáng thứ Ba',
    });
    expect(slotTue.status).toBe('open');
    expect(slotTue.remainingSlots).toBe(1);

    // 2) Wed 2027-04-21 CA_CHIEU in deptA (empA is eligible; empB has already_assigned)
    const slotWed = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-21',
      departmentId: deptA,
      slotsNeeded: 1,
    });

    // 3) Thu 2027-04-22 CA_SANG in deptA (empA has approved_leave; empB is eligible)
    const slotThu = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-22',
      departmentId: deptA,
      slotsNeeded: 1,
    });

    // 4) Fri 2027-04-23 CA_SANG org-wide (departmentId null) created by admin
    const slotFriOrg = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-23',
      slotsNeeded: 1,
    });
    expect(slotFriOrg.departmentId).toBeNull();

    // 5) Sat 2027-04-24 CA_SANG in deptB created by otherMgr
    const slotSatDeptB = await o.exec<HrShiftOpenSlotView>(o.otherMgr, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-24',
      departmentId: deptB,
      slotsNeeded: 2,
    });

    // Cross-org isolation check
    await expect(orgB.exec(orgB.owner, 'hr.shift.open_slot.close', { id: slotTue.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });

    // L1 manager cannot view deptB slots
    const mgrAList = await o.query<HrShiftOpenSlotListResult>(o.manager, 'hr.shift.open_slot.list', {
      weekStart: '2027-04-19',
    });
    expect(mgrAList.slots.map((s) => s.id).sort()).toEqual([slotTue.id, slotWed.id, slotThu.id].sort());

    // Self-service filtering & eligibility checks
    const selfA = await o.query<HrSelfShiftOpenSlotListResult>(o.staffA, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-04-19',
    });
    // empA sees deptA + org-wide slots, NOT deptB
    expect(selfA.slots.map((s) => s.id).sort()).toEqual([slotTue.id, slotWed.id, slotThu.id, slotFriOrg.id].sort());
    expect(selfA.slots.find((s) => s.id === slotTue.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'short_rest',
    });
    expect(selfA.slots.find((s) => s.id === slotWed.id)).toMatchObject({
      eligible: true,
      ineligibleReason: null,
    });
    expect(selfA.slots.find((s) => s.id === slotThu.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'approved_leave',
    });

    const selfB = await o.query<HrSelfShiftOpenSlotListResult>(o.staffB, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-04-19',
    });
    expect(selfB.slots.find((s) => s.id === slotTue.id)).toMatchObject({
      eligible: true,
      ineligibleReason: null,
    });
    expect(selfB.slots.find((s) => s.id === slotWed.id)).toMatchObject({
      eligible: false,
      ineligibleReason: 'already_assigned',
    });

    // staffC (deptB) cannot see deptA slots and gets 403 submitting to deptA slot
    const selfC = await o.query<HrSelfShiftOpenSlotListResult>(o.staffC, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-04-19',
    });
    expect(selfC.slots.map((s) => s.id).sort()).toEqual([slotFriOrg.id, slotSatDeptB.id].sort());
    await expect(
      o.exec(o.staffC, 'hr.self.shift.open_claim.submit', { openSlotId: slotWed.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // staffA cannot submit to short_rest slot
    await expect(
      o.exec(o.staffA, 'hr.self.shift.open_claim.submit', { openSlotId: slotTue.id }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_OPEN_CLAIM_INELIGIBLE', status: 409 });

    // Test submit -> cancel -> re-submit -> competing claim -> approve -> auto-fill & auto-reject + chat delivery
    const claimAInitial = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotFriOrg.id,
      note: 'Em xin nhận ca thứ Sáu',
    });
    expect(claimAInitial.status).toBe('pending');

    // Duplicate submit rejected
    await expect(
      o.exec(o.staffA, 'hr.self.shift.open_claim.submit', { openSlotId: slotFriOrg.id }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_OPEN_CLAIM_DUPLICATE', status: 409 });

    // staffB cannot cancel staffA's claim (shift_open_claim_select RLS hides another employee's claim as 404 NOT_FOUND)
    await expect(
      o.exec(o.staffB, 'hr.self.shift.open_claim.cancel', { claimId: claimAInitial.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const cancelledA = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.cancel', {
      claimId: claimAInitial.id,
    });
    expect(cancelledA.status).toBe('cancelled');

    // Re-submit after cancel succeeds
    const claimA = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotFriOrg.id,
      note: 'Đăng ký lại ca thứ Sáu',
    });
    const claimB = await o.exec<HrSelfShiftOpenClaimResult>(o.staffB, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotFriOrg.id,
    });

    // L1 manager cannot approve org-wide slot (departmentId null; shift_open_claim_select RLS hides non-managed-dept claims as 404 NOT_FOUND)
    await expect(
      o.exec(o.manager, 'hr.shift.open_claim.approve', { claimId: claimA.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Setup Telegram chat channel & staffA opt-in link
    const sentTexts: string[] = [];
    const tgFetch: typeof fetch = async (input, init): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -100111, type: 'supergroup' } }), { status: 200 });
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_send_messages: true } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/sendMessage') && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { text?: string };
        if (parsed.text) sentTexts.push(parsed.text);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
    };

    const tgChannel = await saveHrChatChannel(
      {
        runtime: rt,
        broker: vault,
        saves: new HrChatSaveBudget(),
        fetch: tgFetch,
      },
      { orgId: o.orgId, orgSlug: o.slug, actor: asUser(o.owner), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-100111' },
    );

    await o.exec(o.staffA, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '555001122',
      consentAccepted: true,
    });

    // Admin approves claimA with notifyChat: true
    const approveRes = await o.exec<HrShiftOpenClaimDecisionResult>(o.admin, 'hr.shift.open_claim.approve', {
      claimId: claimA.id,
      reviewNote: 'Đồng ý tăng ca',
      notifyChat: true,
    });
    expect(approveRes.claim.status).toBe('approved');
    expect(approveRes.slot.status).toBe('filled');
    expect(approveRes.slot.approvedCount).toBe(1);
    expect(approveRes.slot.remainingSlots).toBe(0);
    expect(approveRes.assignmentId).toBeTruthy();
    expect(approveRes.autoRejectedCount).toBe(1);
    expect(approveRes.queuedChatCount).toBe(1);

    // Verify published shift_assignment created and visible to staffA
    const selfShiftsAfter = await o.query<HrSelfShiftsResult>(o.staffA, 'hr.self.shifts.list', {
      weekStart: '2027-04-19',
    });
    const assignedFri = selfShiftsAfter.assignments.find((a) => a.workDate === '2027-04-23');
    expect(assignedFri?.publishStatus).toBe('published');
    expect(assignedFri?.id).toBe(approveRes.assignmentId);

    // Verify competing pending claimB was auto-rejected with review_note = 'slot_filled'
    const claimsListAfter = await o.query<HrShiftOpenClaimListResult>(o.admin, 'hr.shift.open_claim.list', {
      openSlotId: slotFriOrg.id,
    });
    const autoRejectedB = claimsListAfter.claims.find((c) => c.id === claimB.id)!;
    expect(autoRejectedB.status).toBe('rejected');
    expect(autoRejectedB.reviewNote).toBe('slot_filled');

    // Verify PDPL-safe chat delivery payload & worker send
    const deliveryRows = await adminPool.query<{
      id: string;
      kind: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT id, kind, deep_link_path, summary_meta
         FROM ludy_hr.chat_delivery
        WHERE org_id = $1 AND kind = 'open_shift_decision'`,
      [o.orgId],
    );
    expect(deliveryRows.rows).toHaveLength(1);
    const delivery = deliveryRows.rows[0]!;
    expect(delivery.deep_link_path).toBe(`/o/${o.slug}/hr/my`);
    expect(delivery.summary_meta).toMatchObject({
      event: 'open_shift_decision',
      kind: 'open_shift_decision',
      status: 'approved',
      date: '2027-04-23',
    });
    expect(JSON.stringify(delivery.summary_meta)).not.toContain('Nguyễn Văn An');

    const jobOutcome = await runHrChatJob(
      {
        runtime: workerRt,
        broker: vault,
        publicUrl: 'https://app.ludy.vn',
        telegramFetch: tgFetch,
      },
      { orgId: o.orgId, id: delivery.id },
    );
    expect(jobOutcome).toBe('sent');
    expect(sentTexts[0]).toContain('Ludy HR: Dang ky nhan ca trong da duoc duyet (2027-04-23)');
    expect(sentTexts[0]).toContain(`https://app.ludy.vn/o/${o.slug}/hr/my`);

    // Conflict detected after claim submission (e.g. draft shift assigned later creating < 12h rest)
    const claimBWeds = await o.exec<HrSelfShiftOpenClaimResult>(o.staffB, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotTue.id,
    });
    // Manager assigns a DRAFT CA_CHIEU shift on Mon 2027-04-19 (invisible to staffB, visible to manager) -> 8h rest before Tue CA_SANG!
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empB!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-19',
      publishStatus: 'draft',
    });

    const mgrClaimsTue = await o.query<HrShiftOpenClaimListResult>(o.manager, 'hr.shift.open_claim.list', {
      openSlotId: slotTue.id,
      status: 'pending',
    });
    expect(mgrClaimsTue.claims[0]).toMatchObject({
      id: claimBWeds.id,
      hasRestConflict: true,
      hasLeaveConflict: false,
    });

    // Approve is blocked due to < 12h short rest with draft shift
    await expect(
      o.exec(o.manager, 'hr.shift.open_claim.approve', { claimId: claimBWeds.id }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_OPEN_CLAIM_INELIGIBLE', status: 409 });

    // L1 manager cannot set notifyChat: true on reject, but CAN reject with notifyChat: false
    await expect(
      o.exec(o.manager, 'hr.shift.open_claim.reject', { claimId: claimBWeds.id, notifyChat: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const rejectedRes = await o.exec<HrShiftOpenClaimDecisionResult>(o.manager, 'hr.shift.open_claim.reject', {
      claimId: claimBWeds.id,
      reviewNote: 'Không đủ 12h nghỉ giữa ca',
    });
    expect(rejectedRes.claim.status).toBe('rejected');

    // Close open slot auto-rejects pending claim with 'slot_closed'
    const claimC = await o.exec<HrSelfShiftOpenClaimResult>(o.staffC, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotSatDeptB.id,
    });
    const closedSlot = await o.exec<HrShiftOpenSlotView>(o.otherMgr, 'hr.shift.open_slot.close', {
      id: slotSatDeptB.id,
    });
    expect(closedSlot.status).toBe('closed');

    const deptBClaims = await o.query<HrShiftOpenClaimListResult>(o.otherMgr, 'hr.shift.open_claim.list', {
      openSlotId: slotSatDeptB.id,
    });
    expect(deptBClaims.claims.find((c) => c.id === claimC.id)).toMatchObject({
      status: 'rejected',
      reviewNote: 'slot_closed',
    });
  });

  it('tracks multi-slot remainingSlots without peer PII, blocks over-capacity submit, and fails closed on SQL boundaries (#7909)', async () => {
    const o = await setupOrg('n7909');
    const orgB = await setupOrg('n7909b');
    const db = createDb(appPool);
    const unlinkedUser = await upsertIdentity(db, {
      issuer: 'hr18b',
      subject: `n7909-unlinked-${randomUUID().slice(0, 8)}`,
      email: `n7909-unlinked-${randomUUID().slice(0, 8)}@hr18b.test`,
      name: 'Thành Viên Chưa Liên Kết',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [o.orgId, unlinkedUser],
    );

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`,
        [o.orgId],
      )
    ).rows[0]!.id;
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh phụ', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const { departmentId: deptA } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Cửa hàng Quận 1',
      payFunction: 'sales',
    });
    const { departmentId: deptB } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kho Quận 7',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptA, managerUserId: o.manager });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptB, managerUserId: o.otherMgr });

    const { employeeId: empA } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Văn An',
        departmentId: deptA,
        jobTitle: 'Nhân viên bán hàng',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empA, userId: o.staffA }, asMfa(o.owner));

    const { employeeId: empB } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Trần Thị Bình',
        departmentId: deptA,
        jobTitle: 'Thu ngân',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empB, userId: o.staffB }, asMfa(o.owner));

    const { employeeId: empC } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Lê Thị Cúc',
        departmentId: deptB,
        jobTitle: 'Thủ kho',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
      },
      asMfa(o.owner),
    );
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empC, userId: o.staffC }, asMfa(o.owner));

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const tplSang = seeded.templates.find((t) => t.code === 'CA_SANG')!;

    // 1. Multi-employee slotsNeeded=2 flow (deptA + org-wide)
    const multiSlot = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-10',
      departmentId: deptA,
      slotsNeeded: 2,
    });
    const orgWideSlot = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-11',
      slotsNeeded: 2,
    });
    const deptBSlot = await o.exec<HrShiftOpenSlotView>(o.otherMgr, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-12',
      departmentId: deptB,
      slotsNeeded: 2,
    });

    const claimA = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: multiSlot.id,
      note: 'Nhân viên A đăng ký ca 2 người',
    });
    const approveA = await o.exec<HrShiftOpenClaimDecisionResult>(o.manager, 'hr.shift.open_claim.approve', {
      claimId: claimA.id,
    });
    expect(approveA.slot.status).toBe('open');
    expect(approveA.slot.approvedCount).toBe(1);
    expect(approveA.slot.remainingSlots).toBe(1);

    // Employee B sees remainingSlots === 1, slotsNeeded === 2, eligible === true, and ZERO peer PII
    const selfBView = await o.query<HrSelfShiftOpenSlotListResult>(o.staffB, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-05-10',
    });
    const multiForB = selfBView.slots.find((s) => s.id === multiSlot.id)!;
    expect(multiForB).toMatchObject({
      slotsNeeded: 2,
      remainingSlots: 1,
      status: 'open',
      claimId: null,
      claimStatus: null,
      claimNote: null,
      eligible: true,
      ineligibleReason: null,
    });
    const serializedForB = JSON.stringify(multiForB);
    expect(serializedForB).not.toContain('Nguyễn Văn An');
    expect(serializedForB).not.toContain(empA!);
    expect(serializedForB).not.toContain(claimA.id);

    // Employee B claims & gets approved -> transitions to 'filled', remainingSlots === 0
    const claimB = await o.exec<HrSelfShiftOpenClaimResult>(o.staffB, 'hr.self.shift.open_claim.submit', {
      openSlotId: multiSlot.id,
    });
    const approveB = await o.exec<HrShiftOpenClaimDecisionResult>(o.manager, 'hr.shift.open_claim.approve', {
      claimId: claimB.id,
    });
    expect(approveB.slot.status).toBe('filled');
    expect(approveB.slot.approvedCount).toBe(2);
    expect(approveB.slot.remainingSlots).toBe(0);

    const selfBFilled = await o.query<HrSelfShiftOpenSlotListResult>(o.staffB, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-05-10',
    });
    expect(selfBFilled.slots.find((s) => s.id === multiSlot.id)).toMatchObject({
      status: 'filled',
      remainingSlots: 0,
      eligible: false,
      ineligibleReason: 'already_claimed',
    });

    // Approve one claim on orgWideSlot and one claim on deptBSlot for SQL boundary tests
    const claimOrgA = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: orgWideSlot.id,
    });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.admin, 'hr.shift.open_claim.approve', { claimId: claimOrgA.id });
    const claimDeptC = await o.exec<HrSelfShiftOpenClaimResult>(o.staffC, 'hr.self.shift.open_claim.submit', {
      openSlotId: deptBSlot.id,
    });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.otherMgr, 'hr.shift.open_claim.approve', { claimId: claimDeptC.id });

    // 2. Capacity blocking on hr.self.shift.open_claim.submit when open slot already has approvedCount >= slotsNeeded
    const capSlot = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-13',
      departmentId: deptA,
      slotsNeeded: 1,
    });
    // Simulate stale open status with an existing approved claim in DB
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_open_claim
         (org_id, legal_entity_id, open_slot_id, employee_id, status, reviewed_by, reviewed_at, created_by)
       VALUES ($1, $2, $3, $4, 'approved', $5, now(), $6)`,
      [o.orgId, defaultEntityId, capSlot.id, empA, o.manager, o.staffA],
    );
    const selfBCapView = await o.query<HrSelfShiftOpenSlotListResult>(o.staffB, 'hr.self.shift.open_slot.list', {
      weekStart: '2027-05-10',
    });
    expect(selfBCapView.slots.find((s) => s.id === capSlot.id)).toMatchObject({
      status: 'open',
      slotsNeeded: 1,
      remainingSlots: 0,
      eligible: false,
      ineligibleReason: 'slot_unavailable',
    });
    await expect(
      o.exec(o.staffB, 'hr.self.shift.open_claim.submit', { openSlotId: capSlot.id }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_OPEN_SLOT_NOT_OPEN', status: 409 });

    // 3. Direct SQL security boundaries on ludy_hr.count_approved_open_slot_claims
    const queryCountHelper = async (
      ctxObj: Record<string, unknown>,
      pOrgId: string,
      pEntityId: string,
      pSlotIds: string[],
    ) => {
      const client = await adminPool.connect();
      let failed = false;
      try {
        await client.query('BEGIN');
        await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
        await client.query('SET LOCAL ROLE ludy_tenant');
        const { rows } = await client.query<{ open_slot_id: string; approved_count: number }>(
          `SELECT open_slot_id, approved_count
             FROM ludy_hr.count_approved_open_slot_claims($1::uuid, $2::uuid, $3::uuid[])`,
          [pOrgId, pEntityId, pSlotIds],
        );
        await client.query('ROLLBACK');
        return rows;
      } catch (err) {
        failed = true;
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release(failed);
      }
    };

    const allSlots = [multiSlot.id, orgWideSlot.id, deptBSlot.id];

    // Linked deptA employee sees deptA + org-wide, NOT deptB
    const staffARows = await queryCountHelper(
      { v: 1, org: o.orgId, actor: 'user', user: o.staffA, role: 'member', le_scope: ['*'], flags: [] },
      o.orgId,
      defaultEntityId,
      allSlots,
    );
    expect(new Map(staffARows.map((r) => [r.open_slot_id, r.approved_count]))).toEqual(
      new Map([
        [multiSlot.id, 2],
        [orgWideSlot.id, 1],
      ]),
    );

    // DeptA manager (without payroll_employee record) sees deptA + org-wide, NOT deptB
    const mgrARows = await queryCountHelper(
      { v: 1, org: o.orgId, actor: 'user', user: o.manager, role: 'member', le_scope: ['*'], flags: [] },
      o.orgId,
      defaultEntityId,
      allSlots,
    );
    expect(new Map(mgrARows.map((r) => [r.open_slot_id, r.approved_count]))).toEqual(
      new Map([
        [multiSlot.id, 2],
        [orgWideSlot.id, 1],
      ]),
    );

    // Cross-org p_org_id fails closed
    expect(
      await queryCountHelper(
        { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Unlinked member & viewer fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: unlinkedUser, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.viewer, role: 'viewer', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Wrong le_scope fails closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: [otherEntityId], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Other-department slot IDs for dept-scoped employee & manager fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.staffA, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        [deptBSlot.id],
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.manager, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        [deptBSlot.id],
      ),
    ).toEqual([]);

    // System / non-user, mcp_*, and member_vy contexts fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'system', user: null, role: null, le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'mcp_tool', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'member_vy', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
  });
});
