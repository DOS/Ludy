// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-1, #8478): Contract expiry & Art. 20 lifecycle queue, SME addendum templates,
// cross-LE scoping, and PDPL-safe link-only Zalo OA / Telegram / Slack reminders DB tests.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_CHAT_SUMMARY_META_KEYS,
  HR_SME_ADDENDUM_TEMPLATE_KEYS,
  vietnamToday,
  type HrAddendumWriteResult,
  type HrContractLifecycleQueueView,
  type HrContractLifecycleRemindersResult,
  type HrSelfChatLinkState,
  type HrSmeAddendumTemplatesResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type CommandContext,
  type QueryContext,
  type UserActor,
} from '@ludy/kernel-runtime';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { type HrChatJobDeps } from '../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  type HrChatDeps,
} from '../src/hr-chat-save.ts';
import { runHrChatSweep } from '../src/hr-chat-sweep.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic test-only fixtures built from parts so secret scanners stay quiet.
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage23TestOnly'].join(':');
const ZALO_OA_TOKEN = ['zaloOaTestToken', 'Stage23Only', '000111222'].join('_');
const ZALO_ADMIN_USER_ID = '9876543210987654321';
const ZALO_MEMBER_USER_ID = '1122334455667788990';
const SLACK_PATH = ['services', 'T0000000A', 'B0000000B', 'stage23testsecretxyz'].join('/');
const SLACK_URL = `https://hooks.slack.com/${SLACK_PATH}`;

suite('HR Stage 23 contract expiry & Art. 20 queue, SME addendum templates & PDPL reminders (#8478)', () => {
  const dbName = `ludy_test_hr23a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let worker: Runtime;

  let orgId = '';
  let orgSlug = '';
  let legalEntityId = '';
  let legalEntityBId = '';
  let otherOrgId = '';
  let otherEntityId = '';
  let deptAdminId = '';
  let deptMemberId = '';
  let deptBId = '';

  const USER_KEYS = ['owner', 'scopedAdmin', 'adminMgr', 'memberMgr', 'viewer', 'otherOwner'] as const;
  type UserKey = (typeof USER_KEYS)[number];
  const users: Record<UserKey, string> = {
    owner: '',
    scopedAdmin: '',
    adminMgr: '',
    memberMgr: '',
    viewer: '',
    otherOwner: '',
  };

  const vaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([vaultKey]);
  const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (who: UserKey): UserActor => ({
    type: 'user',
    userId: users[who],
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const exec = <O = unknown>(
    who: UserKey,
    name: string,
    input: unknown = {},
    targetOrg = orgId,
    actor: UserActor = asUser(who),
  ) => runtime.execute<O>(name, input, { actor, orgId: targetOrg });
  const query = <O = unknown>(who: UserKey, name: string, input: unknown = {}, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });

  const tgRequests: Array<{ url: string; body: string }> = [];
  const zaloRequests: Array<{ url: string; body: string }> = [];
  const slackRequests: Array<{ url: string; body: string }> = [];

  const mockTelegramFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    tgRequests.push({ url: input, body });
    if (input.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr23_bot' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChat')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: -1001234567890, type: 'supergroup', title: 'HR Contracts' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChatMember')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { status: 'administrator', can_post_messages: true, can_send_messages: true },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 231 } }), { status: 200 });
  };

  const mockZaloFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    zaloRequests.push({ url: input, body: String(init?.body ?? '') });
    return new Response(
      JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zalo-23-1' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const mockSlackFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    slackRequests.push({ url, body: String(init?.body ?? '') });
    return new Response('ok', { status: 200 });
  };

  const apiDeps = (): HrChatDeps => ({
    runtime,
    broker: vault,
    publicUrl: 'https://app.ludy.test',
    fetch: mockTelegramFetch,
    saves: new HrChatSaveBudget(1000),
    tests: new HrChatTestBudget(1000),
  });

  const jobDeps = (): HrChatJobDeps => ({
    runtime: worker,
    broker: vault,
    publicUrl: 'https://app.ludy.test',
    telegramFetch: mockTelegramFetch,
    zaloFetch: mockZaloFetch,
    slackFetch: mockSlackFetch as typeof fetch,
  });

  async function createEmployeeWithContract(args: {
    name: string;
    departmentId?: string | null;
    legalEntityId?: string;
    effectiveFrom: string;
    contractType: 'fixed_term' | 'indefinite' | 'none';
    termMonths?: number | null;
    contractEndOn?: string | null;
    fixedTermSequence?: number | null;
    baseWage?: string;
    phone?: string;
  }): Promise<{ employeeId: string; employmentId: string }> {
    const created = await exec<HrWritten>('owner', 'hr.payroll.employee.add', {
      ...(args.legalEntityId ? { legalEntityId: args.legalEntityId } : {}),
      ...(args.departmentId ? { departmentId: args.departmentId } : {}),
      displayName: args.name,
      ...(args.phone ? { phone: args.phone } : {}),
      employment: {
        effectiveFrom: args.effectiveFrom,
        contractType: args.contractType,
        ...(args.termMonths !== undefined && args.termMonths !== null ? { termMonths: args.termMonths } : {}),
        ...(args.contractEndOn !== undefined && args.contractEndOn !== null
          ? { contractEndOn: args.contractEndOn }
          : {}),
        ...(args.fixedTermSequence !== undefined && args.fixedTermSequence !== null
          ? { fixedTermSequence: args.fixedTermSequence }
          : {}),
        region: 'I',
        baseWage: args.baseWage ?? '18000000',
        payFunction: 'admin',
      },
    });
    return {
      employeeId: created.employeeId!,
      employmentId: created.employmentId!,
    };
  }

  async function resetOrgEmployees() {
    await adminPool.query('DELETE FROM ludy_hr.contract_addendum WHERE org_id = $1', [orgId]);
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = COALESCE(ended_on, CURRENT_DATE), department_id = NULL
        WHERE org_id = $1 AND status <> 'ended' AND erased_at IS NULL`,
      [orgId],
    );
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(adminPool, appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, subjectVault }).register(defs);

    for (const key of USER_KEYS) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'hr23',
        subject: key,
        email: `${key}@hr23.test`,
        name: `User ${key}`,
      });
    }

    const createdOrg = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 23');
    orgId = createdOrg.orgId;
    orgSlug = createdOrg.slug;

    const otherOrg = await createOrg(runtime, asUser('otherOwner'), 'Cong ty Khac 23');
    otherOrgId = otherOrg.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, users.scopedAdmin, users.adminMgr, users.memberMgr, users.viewer],
    );

    const leRowA = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [orgId],
    );
    legalEntityId = leRowA.rows[0]!.id;

    const leRowB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
       VALUES ($1, 'Chi nhanh B 23', 'branch', false, $2) RETURNING id`,
      [orgId, users.owner],
    );
    legalEntityBId = leRowB.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgId, users.scopedAdmin, legalEntityId, users.owner],
    );

    const otherLe = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [otherOrgId],
    );
    otherEntityId = otherLe.rows[0]!.id;

    const dAdmin = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Nhan su', $3) RETURNING id`,
      [orgId, legalEntityId, users.adminMgr],
    );
    deptAdminId = dAdmin.rows[0]!.id;

    const dMember = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Kinh doanh', $3) RETURNING id`,
      [orgId, legalEntityId, users.memberMgr],
    );
    deptMemberId = dMember.rows[0]!.id;

    const dB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Chi nhanh B', $3) RETURNING id`,
      [orgId, legalEntityBId, users.scopedAdmin],
    );
    deptBId = dB.rows[0]!.id;
  }, 300_000);

  beforeEach(async () => {
    tgRequests.length = 0;
    zaloRequests.length = 0;
    slackRequests.length = 0;
    await adminPool.query('DELETE FROM ludy_hr.chat_delivery WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.member_chat_link WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await resetOrgEmployees();
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('serves all 4 VN SME addendum templates with bilingual VI/EN copy and zero em/en dashes', async () => {
    const res = await query<HrSmeAddendumTemplatesResult>('owner', 'hr.contract.addendum_templates', {});
    expect(res.templates).toHaveLength(4);
    expect(res.templates.map((t) => t.templateKey)).toEqual([...HR_SME_ADDENDUM_TEMPLATE_KEYS]);
    for (const tpl of res.templates) {
      expect(tpl.vi.title.length).toBeGreaterThan(0);
      expect(tpl.vi.changeSummary.length).toBeGreaterThan(0);
      expect(tpl.vi.defaultAddendumPrefix.length).toBeGreaterThan(0);
      expect(tpl.en.title.length).toBeGreaterThan(0);
      expect(tpl.en.changeSummary.length).toBeGreaterThan(0);
      expect(tpl.en.defaultAddendumPrefix.length).toBeGreaterThan(0);
      expect(typeof tpl.affectsPayRate).toBe('boolean');
      expect(typeof tpl.affectsTitle).toBe('boolean');
      expect(JSON.stringify(tpl)).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('evaluates fixed_term_expired, fixed_term_expiring, addendum_pending, Art. 20(2) conversion flag, and excludes ended/erased/indefinite', async () => {
    const today = vietnamToday();

    // 1. Expired 1st fixed-term contract (-5d)
    const exp1End = addCalendarDaysIso(today, -5)!;
    const exp1Start = addCalendarDaysIso(exp1End, -365)!;
    const empExpired = await createEmployeeWithContract({
      name: 'Nguyen Het Han',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: exp1Start,
      contractType: 'fixed_term',
      contractEndOn: exp1End,
      fixedTermSequence: 1,
    });

    // 2. Expiring (+10d) 2nd consecutive fixed-term contract -> Art. 20(2) mustConvertToIndefinite = true
    const term2End = addCalendarDaysIso(today, 10)!;
    const term2Start = addCalendarDaysIso(today, -200)!;
    const term1End = addCalendarDaysIso(term2Start, -1)!;
    const term1Start = addCalendarDaysIso(term1End, -365)!;
    const empArt20 = await createEmployeeWithContract({
      name: 'Tran Dieu 20 Sap Het',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: term1Start,
      contractType: 'fixed_term',
      contractEndOn: term1End,
      fixedTermSequence: 1,
    });
    await exec('owner', 'hr.contract.renew', {
      employeeId: empArt20.employeeId,
      mode: 'contract_renewal',
      effectiveFrom: term2Start,
      contractType: 'fixed_term',
      contractForm: 'electronic',
      contractEndOn: term2End,
      fixedTermSequence: 2,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '20000000',
      taxResident: true,
    });

    // 3. Indefinite contract with a draft addendum -> addendum_pending
    const empDraftAddendum = await createEmployeeWithContract({
      name: 'Le Phu Luc Nhap',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'indefinite',
    });
    const draftAddendum = await exec<HrAddendumWriteResult>('owner', 'hr.addendum.create', {
      employeeId: empDraftAddendum.employeeId,
      employmentId: empDraftAddendum.employmentId,
      addendumNumber: 'PL-LUONG-01',
      effectiveOn: addCalendarDaysIso(today, 3)!,
      changeSummary: 'Dieu chinh tang luong theo ky danh gia.',
      previousPayRate: '18000000',
      newPayRate: '21000000',
      issueImmediately: false,
    });

    // 4. Indefinite contract with only an issued addendum -> excluded
    const empIndefClean = await createEmployeeWithContract({
      name: 'Pham Vo Thoi Han Sach',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -500)!,
      contractType: 'indefinite',
    });
    await exec('owner', 'hr.addendum.create', {
      employeeId: empIndefClean.employeeId,
      employmentId: empIndefClean.employmentId,
      addendumNumber: 'PL-ISSUED-01',
      effectiveOn: today,
      changeSummary: 'Da phat hanh.',
      issueImmediately: true,
    });

    // 5. Fixed-term expiring in +45d -> excluded at horizonDays=30, included at horizonDays=60
    const futureEnd = addCalendarDaysIso(today, 45)!;
    const empFuture = await createEmployeeWithContract({
      name: 'Hoang Con 45 Ngay',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -320)!,
      contractType: 'fixed_term',
      contractEndOn: futureEnd,
      fixedTermSequence: 1,
    });

    // 6. Ended employee with expiring contract -> excluded
    const empEnded = await createEmployeeWithContract({
      name: 'Vu Da Nghi Viec',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 5)!,
      fixedTermSequence: 1,
    });
    await exec('owner', 'hr.payroll.employee.end', {
      employeeId: empEnded.employeeId,
      endedOn: today,
    });

    // 7. Erased employee with expiring contract -> excluded (end employment first, then set erased_at past 10-year retention guard)
    const empErased = await createEmployeeWithContract({
      name: 'Do Da Xoa PDPL',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 5)!,
      fixedTermSequence: 1,
    });
    await exec('owner', 'hr.payroll.employee.end', {
      employeeId: empErased.employeeId,
      endedOn: today,
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = '2040-01-01T00:00:00Z' WHERE org_id = $1 AND id = $2`,
      [orgId, empErased.employeeId],
    );

    const queue = await query<HrContractLifecycleQueueView>('owner', 'hr.contract.lifecycle_queue', {
      horizonDays: 30,
    });
    expect(queue.totalPending).toBe(3);
    expect(queue.fixedTermExpiredCount).toBe(1);
    expect(queue.fixedTermExpiringCount).toBe(1);
    expect(queue.addendumPendingCount).toBe(1);
    expect(queue.mustConvertCount).toBe(1);
    expect(queue.items.map((i) => i.employeeId)).toEqual([
      empExpired.employeeId,
      empArt20.employeeId,
      empDraftAddendum.employeeId,
    ]);

    const expiredItem = queue.items[0]!;
    expect(expiredItem.milestone).toBe('fixed_term_expired');
    expect(expiredItem.daysDelta).toBe(-5);
    expect(expiredItem.consecutiveFixedTermCount).toBe(1);
    expect(expiredItem.mustConvertToIndefinite).toBe(false);
    expect(expiredItem.employeeCode).toBe(`NV-${empExpired.employeeId.slice(0, 8).toUpperCase()}`);

    const art20Item = queue.items[1]!;
    expect(art20Item.milestone).toBe('fixed_term_expiring');
    expect(art20Item.daysDelta).toBe(10);
    expect(art20Item.consecutiveFixedTermCount).toBe(2);
    expect(art20Item.mustConvertToIndefinite).toBe(true);

    const addendumItem = queue.items[2]!;
    expect(addendumItem.milestone).toBe('addendum_pending');
    expect(addendumItem.daysDelta).toBe(3);
    expect(addendumItem.addendumId).toBe(draftAddendum.addendumId);
    expect(addendumItem.addendumNumber).toBe('PL-LUONG-01');

    // Milestone filter preserves summary counts
    const onlyExpiring = await query<HrContractLifecycleQueueView>('owner', 'hr.contract.lifecycle_queue', {
      milestone: 'fixed_term_expiring',
      horizonDays: 30,
    });
    expect(onlyExpiring.totalPending).toBe(3);
    expect(onlyExpiring.items.map((i) => i.employeeId)).toEqual([empArt20.employeeId]);

    // Horizon 60d includes empFuture
    const horizon60 = await query<HrContractLifecycleQueueView>('owner', 'hr.contract.lifecycle_queue', {
      horizonDays: 60,
    });
    expect(horizon60.items.map((i) => i.employeeId)).toContain(empFuture.employeeId);

    // Issuing the draft addendum removes empDraftAddendum from the queue
    await exec('owner', 'hr.addendum.issue', { addendumId: draftAddendum.addendumId });
    const afterIssue = await query<HrContractLifecycleQueueView>('owner', 'hr.contract.lifecycle_queue', {
      horizonDays: 30,
    });
    expect(afterIssue.addendumPendingCount).toBe(0);
    expect(afterIssue.items.map((i) => i.employeeId)).not.toContain(empDraftAddendum.employeeId);
  });

  it('enforces cross-tenant 404, legal-entity scope 403/RLS 404, and blocks member/viewer with 403', async () => {
    const today = vietnamToday();
    const empA = await createEmployeeWithContract({
      name: 'Nhan su LE A',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 7)!,
      fixedTermSequence: 1,
    });
    await createEmployeeWithContract({
      name: 'Nhan su LE B',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 7)!,
      fixedTermSequence: 1,
    });

    await expect(query('memberMgr', 'hr.contract.addendum_templates', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.contract.addendum_templates', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('memberMgr', 'hr.contract.lifecycle_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.contract.lifecycle_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('memberMgr', 'hr.contract.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('viewer', 'hr.contract.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      query('owner', 'hr.contract.lifecycle_queue', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec('owner', 'hr.contract.reminders.send', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    const queueDef = hrQueries.find((q) => q.name === 'hr.contract.lifecycle_queue')!;
    const remindersDef = hrCommands.find((c) => c.name === 'hr.contract.reminders.send')!;
    const adminDb = createDb(adminPool);
    const makeQueryCtx = (trx: QueryContext['trx']): QueryContext => ({
      trx,
      orgId,
      actor: asUser('scopedAdmin'),
      role: 'admin',
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });
    const makeCommandCtx = (trx: CommandContext['trx']): CommandContext => ({
      ...makeQueryCtx(trx),
      commandId: randomUUID(),
      proposalId: null,
      now: new Date(),
      build: 'test',
      emit: async () => randomUUID(),
      activity: async () => undefined,
      audit: () => undefined,
      permissionEntity: () => undefined,
      seal: async (_ref, _place, value) => value,
      resealSubject: async (_from, _to, items) => items.map((i) => i.sealed),
      subjectHash: async () => '0'.repeat(64),
      keyedHash: () => '0'.repeat(64),
      keyedHashKeyId: () => 'test-key',
      run: async <O>() => undefined as O,
      tryRun: async <O>() => ({ status: 'ok' as const, value: undefined as O }),
      numbering: {
        allocate: async () => {
          throw new Error('unexpected allocate');
        },
        void: async () => {
          throw new Error('unexpected void');
        },
      },
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${users.scopedAdmin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${legalEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      const scopedQueue = (await queueDef.handler(makeQueryCtx(trx), {})) as HrContractLifecycleQueueView;
      expect(scopedQueue.items.map((i) => i.employeeId)).toEqual([empA.employeeId]);
      await expect(
        queueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${users.scopedAdmin}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${legalEntityId}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      await expect(
        queueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        remindersDef.handler(makeCommandCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });
  });

  it('routes admin Zalo OA opt-in personally, falls back plain member and out-of-scope admin managers to org Slack, deduplicates dryRun and repeat sends, and strips PII', async () => {
    const today = vietnamToday();

    // Link manager users as active employees so hr.self.chat_link.save works
    const adminEmp = await createEmployeeWithContract({
      name: 'Tran Admin Manager',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'indefinite',
    });
    await exec('owner', 'hr.payroll.employee.link_member', {
      employeeId: adminEmp.employeeId,
      userId: users.adminMgr,
    });

    const memberEmp = await createEmployeeWithContract({
      name: 'Le Member Manager',
      departmentId: deptMemberId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'indefinite',
    });
    await exec('owner', 'hr.payroll.employee.link_member', {
      employeeId: memberEmp.employeeId,
      userId: users.memberMgr,
    });

    const scopedAdminEmp = await createEmployeeWithContract({
      name: 'Pham Scoped Admin Manager',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'indefinite',
    });
    await exec('owner', 'hr.payroll.employee.link_member', {
      employeeId: scopedAdminEmp.employeeId,
      userId: users.scopedAdmin,
    });

    // Save Zalo OA channel; opt in adminMgr, memberMgr (plain member), and scopedAdmin (LE A only)
    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'HR Zalo OA', oaAccessToken: ZALO_OA_TOKEN },
    );
    await exec<HrSelfChatLinkState>('adminMgr', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_ADMIN_USER_ID,
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('memberMgr', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_MEMBER_USER_ID,
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('scopedAdmin', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: '777888999000111222',
      consentAccepted: true,
    });

    // Target employees with sensitive names/wages/phones to verify zero PII leakage
    const empZaloTarget = await createEmployeeWithContract({
      name: 'Nguyen Salary 25000000 Ref 000123456789',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -370)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -3)!,
      fixedTermSequence: 1,
      baseWage: '25000000',
      phone: '0901234567',
    });
    const empMemberMgrTarget = await createEmployeeWithContract({
      name: 'Hoang MemberFallback 19999999',
      departmentId: deptMemberId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -350)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 8)!,
      fixedTermSequence: 1,
      baseWage: '19999999',
      phone: '0907654321',
    });
    const empOutOfScopeAdminTarget = await createEmployeeWithContract({
      name: 'Bui CrossLeAdmin 18888888',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -350)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 9)!,
      fixedTermSequence: 1,
      baseWage: '18888888',
    });

    const queue = await query<HrContractLifecycleQueueView>('owner', 'hr.contract.lifecycle_queue', {});
    expect(queue.adminChannelReady).toBe(false);
    expect(queue.items.find((i) => i.employeeId === empZaloTarget.employeeId)?.hasManagerChatOptIn).toBe(true);
    // Plain 'member' manager must NOT receive personal Zalo OA opt-in routing
    expect(queue.items.find((i) => i.employeeId === empMemberMgrTarget.employeeId)?.hasManagerChatOptIn).toBe(false);
    // Out-of-scope 'admin' manager (LE A only, dept in LE B) must NOT receive personal routing for LE B
    expect(queue.items.find((i) => i.employeeId === empOutOfScopeAdminTarget.employeeId)?.hasManagerChatOptIn).toBe(
      false,
    );

    // Dry run before any Slack channel: 3 employees evaluated, 0 queued, 2 skippedNoChannel
    const dryBefore = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {
      dryRun: true,
    });
    expect(dryBefore.dryRun).toBe(true);
    expect(dryBefore.employeesCount).toBe(3);
    expect(dryBefore.queuedCount).toBe(0);
    expect(dryBefore.deduplicatedCount).toBe(0);
    expect(dryBefore.skippedNoChannelCount).toBe(2);

    // Live send without Slack: queues only adminMgr Zalo OA, skips the other 2
    const firstSend = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {});
    expect(firstSend.employeesCount).toBe(3);
    expect(firstSend.queuedCount).toBe(1);
    expect(firstSend.deduplicatedCount).toBe(0);
    expect(firstSend.skippedNoChannelCount).toBe(2);
    expect(firstSend.deferredCount).toBe(0);

    // Dry run AFTER live send: detects the already-queued item as deduplicated
    const dryAfterFirst = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {
      dryRun: true,
    });
    expect(dryAfterFirst.queuedCount).toBe(0);
    expect(dryAfterFirst.deduplicatedCount).toBe(1);
    expect(dryAfterFirst.skippedNoChannelCount).toBe(2);

    // Add org Slack fallback and re-send -> empZaloTarget deduplicates, both fallback targets queue to Slack
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );
    const secondSend = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {});
    expect(secondSend.employeesCount).toBe(3);
    expect(secondSend.queuedCount).toBe(2);
    expect(secondSend.deduplicatedCount).toBe(1);
    expect(secondSend.skippedNoChannelCount).toBe(0);

    // Repeat send deduplicates all 3
    const thirdSend = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {});
    expect(thirdSend.queuedCount).toBe(0);
    expect(thirdSend.deduplicatedCount).toBe(3);
    expect(thirdSend.skippedNoChannelCount).toBe(0);

    // Inspect chat_delivery rows: zero PII, strict HR_CHAT_SUMMARY_META_KEYS, exact dedupe_key & deep_link_path
    const deliveries = await adminPool.query<{
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'contract_lifecycle_reminder'
       ORDER BY created_at ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(3);

    const allowedKeys = new Set<string>(HR_CHAT_SUMMARY_META_KEYS);
    for (const row of deliveries.rows) {
      expect(Object.keys(row.summary_meta).every((k) => allowedKeys.has(k))).toBe(true);
      const rawJson = JSON.stringify(row.summary_meta);
      expect(rawJson).not.toContain('Nguyen Salary');
      expect(rawJson).not.toContain('25000000');
      expect(rawJson).not.toContain('000123456789');
      expect(rawJson).not.toContain('0901234567');
      expect(rawJson).not.toContain('Hoang MemberFallback');
      expect(rawJson).not.toContain('19999999');
      expect(rawJson).not.toContain('Bui CrossLeAdmin');
      expect(rawJson).not.toContain('18888888');
    }

    const zaloDelivery = deliveries.rows.find((d) => d.recipient_user_id === users.adminMgr)!;
    expect(zaloDelivery.dedupe_key).toBe(`contract_rem:${empZaloTarget.employeeId}:fixed_term_expired:${today}`);
    expect(zaloDelivery.deep_link_path).toBe(
      `/${orgSlug}/hr/employees?employeeId=${empZaloTarget.employeeId}&tab=contracts`,
    );

    const slackDeliveries = deliveries.rows.filter((d) => d.recipient_user_id === null);
    expect(slackDeliveries).toHaveLength(2);
    expect(slackDeliveries.map((d) => d.dedupe_key).sort()).toEqual(
      [
        `contract_rem:${empMemberMgrTarget.employeeId}:fixed_term_expiring:${today}`,
        `contract_rem:${empOutOfScopeAdminTarget.employeeId}:fixed_term_expiring:${today}`,
      ].sort(),
    );

    // Audit event must contain zero employee PII
    const auditRes = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.contract.reminders.send'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgId],
    );
    const auditJson = JSON.stringify(auditRes.rows[0]?.detail ?? {});
    expect(auditJson).not.toContain('Nguyen Salary');
    expect(auditJson).not.toContain('25000000');
    expect(auditJson).not.toContain('000123456789');

    // Worker sweep delivers Zalo OA (1) + Slack (2)
    const swept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(swept.sent).toBe(3);
    expect(zaloRequests).toHaveLength(1);
    expect(slackRequests).toHaveLength(2);
    expect(zaloRequests[0]!.body).toContain(empZaloTarget.employeeId);
    expect(zaloRequests[0]!.body).toContain('tab=contracts');
    expect(zaloRequests[0]!.body).not.toContain('25000000');
    expect(zaloRequests[0]!.body).not.toContain('Nguyen Salary');

    // Verify Telegram opt-in admin manager delivery too
    const tgCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    const tgAdminKey = await upsertIdentity(createDb(appPool), {
      issuer: 'hr23',
      subject: 'tgAdmin',
      email: 'tgAdmin@hr23.test',
      name: 'User tgAdmin',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [orgId, tgAdminKey],
    );
    const tgEmp = await createEmployeeWithContract({
      name: 'Vo Telegram Admin',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'indefinite',
    });
    await exec('owner', 'hr.payroll.employee.link_member', {
      employeeId: tgEmp.employeeId,
      userId: tgAdminKey,
    });
    const dTg = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Telegram', $3) RETURNING id`,
      [orgId, legalEntityId, tgAdminKey],
    );
    await exec<HrSelfChatLinkState>('owner', 'hr.self.chat_link.save', {
      channelId: tgCh.id,
      externalChatId: '555666777',
      consentAccepted: true,
    }, orgId, { type: 'user', userId: tgAdminKey, aal: 'aal1', sessionId: randomUUID() });

    const empTgTarget = await createEmployeeWithContract({
      name: 'Dang Telegram Target',
      departmentId: dTg.rows[0]!.id,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 4)!,
      fixedTermSequence: 1,
    });

    const tgSend = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {
      employeeIds: [empTgTarget.employeeId],
    });
    expect(tgSend.queuedCount).toBe(1);
    tgRequests.length = 0;
    const tgSwept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(tgSwept.sent).toBe(1);
    const tgSent = tgRequests.filter((r) => r.url.endsWith('/sendMessage'));
    expect(tgSent).toHaveLength(1);
    expect(tgSent[0]!.body).toContain(empTgTarget.employeeId);
    expect(tgSent[0]!.body).toContain('tab=contracts');
    expect(tgSent[0]!.body).toContain('555666777');
    expect(tgSent[0]!.body).not.toContain('Dang Telegram Target');
  });

  it('queues both contract lifecycle reminders when an employee id prefix contains cccd (NV-1ACCCD07) alongside another employee (#13217)', async () => {
    const today = vietnamToday();
    const cccdEmpId = '1acccd07-0000-7000-8000-000000000001';

    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack Contract CCCD Hex', webhookUrl: SLACK_URL },
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES ($1, $2, $3, $4, 'Nhan vien Hop dong CCCD Hex', 'active', $5)`,
      [orgId, cccdEmpId, legalEntityId, deptAdminId, users.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment (
         org_id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage,
         contract_end_on, fixed_term_sequence, created_by
       ) VALUES ($1, $2, $3, $4, 'fixed_term', 'I', 18000000, $5, 1, $6)`,
      [
        orgId,
        legalEntityId,
        cccdEmpId,
        addCalendarDaysIso(today, -360)!,
        addCalendarDaysIso(today, 7)!,
        users.owner,
      ],
    );

    const otherEmp = await createEmployeeWithContract({
      name: 'Nhan vien Hop dong thu hai',
      departmentId: deptAdminId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 7)!,
      fixedTermSequence: 1,
    });

    const sent = await exec<HrContractLifecycleRemindersResult>('owner', 'hr.contract.reminders.send', {});
    expect(sent.employeesCount).toBe(2);
    expect(sent.queuedCount).toBe(2);
    expect(sent.skippedNoChannelCount).toBe(0);
    expect(sent.skippedRefusedCount).toBe(0);
    expect(sent.items.map((i) => i.employeeId).sort()).toEqual([cccdEmpId, otherEmp.employeeId].sort());

    const deliveries = await adminPool.query<{ dedupe_key: string; summary_meta: Record<string, unknown> }>(
      `SELECT dedupe_key, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'contract_lifecycle_reminder'
       ORDER BY dedupe_key ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(2);
    const cccdRow = deliveries.rows.find((r) => r.dedupe_key.startsWith(`contract_rem:${cccdEmpId}:`))!;
    expect(String(cccdRow.summary_meta.title)).toContain('(NV-1ACCCD07)');
  });
});
