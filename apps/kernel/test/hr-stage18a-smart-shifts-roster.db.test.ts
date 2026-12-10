// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 S18-1 DB integration tests (#7864) on real PostgreSQL 17:
// 1. Weekly copy roster (`hr.shift.roster.copy_week`) across 1..4 weeks skipping existing target conflicts,
//    ended/erased employees, archived templates, approved leave/trips, and org/public holidays.
// 2. Draft visibility isolation: `hr.self.shifts.list`, SQL RLS `shift_assignment_select`, and self swap submit
//    never expose `'draft'` assignments to regular linked employees.
// 3. Roster publish (`hr.shift.roster.publish`) transitions drafts to `'published'` and optionally enqueues
//    PDPL-safe link-only `'shift_roster_published'` chat deliveries (`/o/<slug>/hr/my`, zero PII) + deduplication.
// 4. RBAC & L1 department scope + cross-org isolation + `org_purge` cleanup of `shift_open_claim` and `shift_open_slot`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrSelfShiftsResult,
  HrShiftAssignmentView,
  HrShiftRosterCopyWeekResult,
  HrShiftRosterPublishResult,
  HrShiftRosterResult,
  HrShiftTemplateSeedResult,
  HrShiftTemplateView,
  HrWritten,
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
import { runHrChatJob } from '../src/hr-chat-job.ts';
import { HrChatSaveBudget, saveHrChatChannel } from '../src/hr-chat-save.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage18aTestOnly'].join(':');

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

suite('HR Stage 18 S18-1 Smart Shifts weekly copy & publish roster (#7864)', () => {
  const store = new MemoryStore();
  const dbName = `ludy_test_hr18a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr18a',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr18a.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const manager = await person('manager', 'Trưởng Bộ Phận A');
    const otherMgr = await person('othermgr', 'Trưởng Bộ Phận B');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 18A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [orgId, admin, manager, otherMgr, staffA, staffB, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, slug, owner, admin, manager, otherMgr, staffA, staffB, viewer, exec, query };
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
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...defs.commands, orgPurgeCommand({ store })],
      queries: defs.queries,
    });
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

  it('copies weekly rosters safely, hides drafts from staff until publish, enqueues PDPL-safe chat notices, and purges Stage 18 tables', async () => {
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

    const { employeeId: empEnded } = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Phạm Văn Cũ',
        departmentId: deptA,
        jobTitle: 'Phụ ca',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '8000000' },
      },
      asMfa(o.owner),
    );

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const tplSang = seeded.templates.find((t) => t.code === 'CA_SANG')!;
    const tplChieu = seeded.templates.find((t) => t.code === 'CA_CHIEU')!;
    const tplToArchive = await o.exec<HrShiftTemplateView>(o.admin, 'hr.shift.template.create', {
      code: 'CA_TAM',
      name: 'Ca tạm',
      startMinute: 9 * 60,
      endMinute: 13 * 60,
      breakMinutes: 0,
    });

    // Source week 2027-04-05..2027-04-11
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empA!,
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-05', // Mon
      note: 'Mở cửa hàng',
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empA!,
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-06', // Tue
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empA!,
      shiftTemplateId: tplToArchive.id,
      workDate: '2027-04-07', // Wed (template will be archived)
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empB!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-07', // Wed -> target 2027-04-14 (approved leave)
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empB!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-08', // Thu -> target 2027-04-15 (approved trip)
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empB!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-09', // Fri -> target 2027-04-16 (org holiday)
    });
    await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empEnded!,
      shiftTemplateId: tplSang.id,
      workDate: '2027-04-05', // Mon (employee will end)
    });

    // Existing conflict on target week 2027-04-12 (must NOT be overwritten!)
    const preExistingTarget = await o.exec<HrShiftAssignmentView>(o.manager, 'hr.shift.assignment.upsert', {
      employeeId: empA!,
      shiftTemplateId: tplChieu.id,
      workDate: '2027-04-12',
      note: 'Ca cố định giữ nguyên',
    });

    // Archive template, end empEnded, add approved leave (2027-04-14), trip (2027-04-15), holiday (2027-04-16)
    await o.exec(o.admin, 'hr.shift.template.archive', { templateId: tplToArchive.id });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEnded!, endedOn: '2027-04-10' }, asMfa(o.owner));

    const leaveReq = await o.exec<{ requestId: string }>(o.staffB, 'hr.self.leave.request_submit', {
      kind: 'annual_leave',
      startOn: '2027-04-14',
      endOn: '2027-04-14',
      days: '1',
      reason: 'Nghỉ phép gia đình',
    });
    await o.exec(o.manager, 'hr.leave_request.approve_l1', { requestId: leaveReq.requestId });
    await o.exec(o.owner, 'hr.leave_request.approve_final', { requestId: leaveReq.requestId }, asMfa(o.owner));

    const tripReq = await o.exec<{ requestId: string }>(o.staffB, 'hr.self.business_trip.submit', {
      startOn: '2027-04-15',
      endOn: '2027-04-15',
      destination: 'Bình Dương',
      purpose: 'Gặp khách hàng',
    });
    await o.exec(o.manager, 'hr.business_trip.approve_l1', { requestId: tripReq.requestId });
    await o.exec(o.owner, 'hr.business_trip.approve_final', { requestId: tripReq.requestId }, asMfa(o.owner));

    await o.exec(o.admin, 'hr.attendance.holidays.upsert', {
      overrideDate: '2027-04-16',
      kind: 'holiday',
      label: 'Nghỉ bù công ty',
    });

    // RBAC & scope checks before copying
    await expect(
      o.exec(o.staffA, 'hr.shift.roster.copy_week', {
        sourceWeekStart: '2027-04-05',
        targetWeekStart: '2027-04-12',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.shift.roster.publish', { weekStart: '2027-04-12' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.otherMgr, 'hr.shift.roster.copy_week', {
        sourceWeekStart: '2027-04-05',
        targetWeekStart: '2027-04-12',
        departmentId: deptA,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      orgB.exec(orgB.owner, 'hr.shift.roster.copy_week', {
        sourceWeekStart: '2027-04-05',
        targetWeekStart: '2027-04-12',
        departmentId: deptA,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // L1 manager copies source week across 2 target weeks (2027-04-12 and 2027-04-19) as draft
    const copyRes = await o.exec<HrShiftRosterCopyWeekResult>(o.manager, 'hr.shift.roster.copy_week', {
      sourceWeekStart: '2027-04-05',
      targetWeekStart: '2027-04-12',
      repeatWeeks: 2,
      departmentId: deptA,
      publishStatus: 'draft',
    });

    expect(copyRes.createdWeeks).toEqual(['2027-04-12', '2027-04-19']);
    // Week 1 (2027-04-12): empA Tue (1). (Mon existing, Wed archived tpl, empB leave/trip/holiday, empEnded inactive)
    // Week 2 (2027-04-19): empA Mon, Tue (2) + empB Wed, Thu, Fri (3) = 5. Total created = 6.
    expect(copyRes.createdCount).toBe(6);
    expect(copyRes.skippedReasons).toEqual({
      existingAssignment: 1,
      inactiveEmployee: 2,
      archivedTemplate: 2,
      approvedLeave: 1,
      approvedTrip: 1,
      publicHoliday: 1,
    });
    expect(copyRes.skippedCount).toBe(8);

    // Pre-existing conflict was NOT overwritten!
    const rosterW1 = await o.query<HrShiftRosterResult>(o.manager, 'hr.shift.roster.get', {
      weekStart: '2027-04-12',
      departmentId: deptA,
    });
    const keptConflict = rosterW1.assignments.find((a) => a.id === preExistingTarget.id)!;
    expect(keptConflict.shiftCode).toBe('CA_CHIEU');
    expect(keptConflict.note).toBe('Ca cố định giữ nguyên');
    expect(keptConflict.publishStatus).toBe('published');
    expect(rosterW1.draftCount).toBe(1);
    expect(rosterW1.publishedCount).toBe(1);

    // Draft visibility check: staffA only sees published shift (2027-04-12), NOT draft (2027-04-13)
    const selfBeforePub = await o.query<HrSelfShiftsResult>(o.staffA, 'hr.self.shifts.list', {
      weekStart: '2027-04-12',
    });
    expect(selfBeforePub.assignments.map((a) => a.workDate)).toEqual(['2027-04-12']);

    const draftTue = rosterW1.assignments.find((a) => a.workDate === '2027-04-13')!;
    expect(draftTue.publishStatus).toBe('draft');
    expect(draftTue.publishedAt).toBeNull();

    // Direct SQL RLS check as staffA cannot see draft row
    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.staffA, o.orgId);
      const visibleRows = await sqlClient.query<{ id: string }>(
        `SELECT id FROM ludy_hr.shift_assignment WHERE org_id = $1 AND work_date = '2027-04-13'`,
        [o.orgId],
      );
      expect(visibleRows.rows).toEqual([]);
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    // Staff cannot submit swap on unpublished draft shift
    await expect(
      o.exec(o.staffA, 'hr.self.shift_swap.submit', {
        requesterAssignmentId: draftTue.id,
        targetEmployeeId: empB!,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // L1 manager cannot publish with notifyChat: true, but CAN publish with notifyChat: false on week 2027-04-19
    await expect(
      o.exec(o.manager, 'hr.shift.roster.publish', {
        weekStart: '2027-04-12',
        departmentId: deptA,
        notifyChat: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const l1Publish = await o.exec<HrShiftRosterPublishResult>(o.manager, 'hr.shift.roster.publish', {
      weekStart: '2027-04-19',
      departmentId: deptA,
      notifyChat: false,
    });
    expect(l1Publish.publishedCount).toBe(5);
    expect(l1Publish.queuedChatCount).toBe(0);

    // Setup Telegram chat channel & staffA opt-in link
    const tgFetch: typeof fetch = async (input): Promise<Response> => {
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
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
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

    // Admin publishes week 2027-04-12 with notifyChat: true
    const adminPub = await o.exec<HrShiftRosterPublishResult>(o.admin, 'hr.shift.roster.publish', {
      weekStart: '2027-04-12',
      notifyChat: true,
    });
    expect(adminPub.publishedCount).toBe(1);
    expect(adminPub.alreadyPublishedCount).toBe(1);
    expect(adminPub.queuedChatCount).toBe(1);
    expect(adminPub.deduplicatedChatCount).toBe(0);
    expect(adminPub.skippedNoOptInCount).toBe(0);

    // Now staffA sees both Mon and Tue
    const selfAfterPub = await o.query<HrSelfShiftsResult>(o.staffA, 'hr.self.shifts.list', {
      weekStart: '2027-04-12',
    });
    expect(selfAfterPub.assignments.map((a) => a.workDate)).toEqual(['2027-04-12', '2027-04-13']);
    expect(selfAfterPub.assignments.every((a) => a.publishStatus === 'published')).toBe(true);

    // Verify PDPL-safe chat_delivery row
    const deliveryRow = (
      await adminPool.query<{
        id: string;
        kind: string;
        deep_link_path: string;
        summary_meta: Record<string, unknown>;
      }>(
        `SELECT id, kind, deep_link_path, summary_meta
           FROM ludy_hr.chat_delivery
          WHERE org_id = $1 AND kind = 'shift_roster_published'`,
        [o.orgId],
      )
    ).rows[0]!;
    expect(deliveryRow.kind).toBe('shift_roster_published');
    expect(deliveryRow.deep_link_path).toBe(`/o/${o.slug}/hr/my`);
    expect(JSON.stringify(deliveryRow.summary_meta)).not.toContain('Nguyễn Văn An');
    expect(JSON.stringify(deliveryRow.summary_meta)).not.toContain('Ca cố định');

    // Run worker delivery job cleanly
    const jobRes = await runHrChatJob(
      { runtime: workerRt, broker: vault, publicUrl: 'https://app.ludy.vn', telegramFetch: tgFetch },
      { orgId: o.orgId, id: deliveryRow.id },
    );
    expect(jobRes).toBe('sent');

    // Idempotent duplicate publish deduplicates chat notification
    const adminPubDup = await o.exec<HrShiftRosterPublishResult>(o.admin, 'hr.shift.roster.publish', {
      weekStart: '2027-04-12',
      notifyChat: true,
    });
    expect(adminPubDup.publishedCount).toBe(0);
    expect(adminPubDup.queuedChatCount).toBe(0);
    expect(adminPubDup.deduplicatedChatCount).toBe(1);

    // Insert shift_open_slot + shift_open_claim and verify org_purge cleans them up
    const slotId = randomUUID();
    const claimId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_open_slot (org_id, id, legal_entity_id, department_id, shift_template_id, work_date, slots_needed)
       VALUES ($1, $2, $3, $4, $5, '2027-04-20', 2)`,
      [o.orgId, slotId, seeded.legalEntityId, deptA, tplSang.id],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_open_claim (org_id, id, legal_entity_id, open_slot_id, employee_id, note)
       VALUES ($1, $2, $3, $4, $5, 'Xin nhận ca sáng')`,
      [o.orgId, claimId, seeded.legalEntityId, slotId, empA],
    );

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) await pClient.query('ROLLBACK').catch(() => { pBroken = true; });
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 18 S18-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of [
      'ludy_hr.shift_open_claim',
      'ludy_hr.shift_open_slot',
      'ludy_hr.shift_swap_request',
      'ludy_hr.shift_assignment',
      'ludy_hr.shift_template',
    ]) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
