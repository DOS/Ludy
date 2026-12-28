// SPDX-License-Identifier: AGPL-3.0-only
// Stage 21 (S21-1, #8267): Probation 30/60-day milestone due queue & Zalo OA / Telegram / Slack PDPL reminders DB tests.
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
  vietnamToday,
  type HrProbationDueQueueView,
  type HrProbationRemindersResult,
  type HrSelfChatLinkState,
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
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage21TestOnly'].join(':');
const ZALO_OA_TOKEN = ['zaloOaTestToken', 'Stage21Only', '000111222'].join('_');
const ZALO_USER_ID = '9876543210987654321';
const SLACK_PATH = ['services', 'T0000000A', 'B0000000B', 'stage21testsecretxyz'].join('/');
const SLACK_URL = `https://hooks.slack.com/${SLACK_PATH}`;

suite('HR Stage 21 probation 30/60-day milestone queue & PDPL reminders (#8267)', () => {
  const dbName = `ludy_test_hr21a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let deptAId = '';
  let deptBId = '';
  const USER_KEYS = ['owner', 'scopedAdmin', 'mgrZalo', 'mgrNoOptIn', 'member', 'viewer', 'otherOwner'] as const;
  type UserKey = (typeof USER_KEYS)[number];
  const users: Record<UserKey, string> = {
    owner: '',
    scopedAdmin: '',
    mgrZalo: '',
    mgrNoOptIn: '',
    member: '',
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
  const exec = <O = unknown>(who: UserKey, name: string, input: unknown = {}, targetOrg = orgId) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrg });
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
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr21_bot' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChat')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: -1001234567890, type: 'supergroup', title: 'HR Ops' } }),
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
    return new Response(JSON.stringify({ ok: true, result: { message_id: 201 } }), { status: 200 });
  };

  const mockZaloFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    zaloRequests.push({ url: input, body: String(init?.body ?? '') });
    return new Response(
      JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zalo-21-1' } }),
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

  async function createEmployeeWithProbation(args: {
    name: string;
    departmentId?: string | null | undefined;
    legalEntityId?: string | undefined;
    effectiveFrom: string;
    probationEndOn: string | null;
    userId?: string | null | undefined;
  }): Promise<string> {
    const created = await exec<HrWritten>('owner', 'hr.payroll.employee.add', {
      ...(args.legalEntityId ? { legalEntityId: args.legalEntityId } : {}),
      ...(args.departmentId ? { departmentId: args.departmentId } : {}),
      displayName: args.name,
      employment: {
        effectiveFrom: args.effectiveFrom,
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
        ...(args.probationEndOn
          ? {
              probationRoleTier: 'college_or_above' as const,
              probationEndOn: args.probationEndOn,
              probationWage: '15500000',
            }
          : {}),
      },
    });
    const employeeId = created.employeeId;
    if (!employeeId) {
      throw new Error('Expected hr.payroll.employee.add to return employeeId');
    }
    if (args.userId) {
      await exec('owner', 'hr.payroll.employee.link_member', {
        employeeId,
        userId: args.userId,
      });
    }
    return employeeId;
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
        issuer: 'hr21',
        subject: key,
        email: `${key}@hr21.test`,
        name: `User ${key}`,
      });
    }

    const createdOrg = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 21');
    orgId = createdOrg.orgId;
    orgSlug = createdOrg.slug;

    const otherOrg = await createOrg(runtime, asUser('otherOwner'), 'Cong ty Khac 21');
    otherOrgId = otherOrg.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.scopedAdmin, users.mgrZalo, users.mgrNoOptIn, users.member, users.viewer],
    );

    const leRowA = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [orgId],
    );
    legalEntityId = leRowA.rows[0]!.id;

    const leRowB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
       VALUES ($1, 'Chi nhanh B', 'branch', false, $2) RETURNING id`,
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

    const dA = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Kinh doanh', $3) RETURNING id`,
      [orgId, legalEntityId, users.mgrZalo],
    );
    deptAId = dA.rows[0]!.id;

    const dB = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Van hanh', $3) RETURNING id`,
      [orgId, legalEntityBId, users.mgrNoOptIn],
    );
    deptBId = dB.rows[0]!.id;

    // Link manager users to active employee records so hr.self.chat_link.save is permitted.
    await createEmployeeWithProbation({
      name: 'Tran Quan Ly Zalo',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(vietnamToday(), -400)!,
      probationEndOn: null,
      userId: users.mgrZalo,
    });
    await createEmployeeWithProbation({
      name: 'Le Quan Ly Chua Link',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(vietnamToday(), -400)!,
      probationEndOn: null,
      userId: users.mgrNoOptIn,
    });
  }, 300_000);

  beforeEach(async () => {
    tgRequests.length = 0;
    zaloRequests.length = 0;
    slackRequests.length = 0;
    await adminPool.query('DELETE FROM ludy_hr.chat_delivery WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.member_chat_link WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await adminPool.query('DELETE FROM ludy_hr.probation_review WHERE org_id = $1', [orgId]);
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = COALESCE(ended_on, CURRENT_DATE), department_id = NULL
        WHERE org_id = $1 AND user_id IS NULL`,
      [orgId],
    );
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('computes 30-day check-in, 7d warning, and due/overdue milestones, excludes pass reviews, and tracks extended_until', async () => {
    const today = vietnamToday();

    // 1. 30-day check-in candidate: 60d inclusive span, effectiveFrom = today - 28 -> day30 = today + 2
    const empDay30 = await createEmployeeWithProbation({
      name: 'Nguyen Van 30 Ngay',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -28)!,
      probationEndOn: addCalendarDaysIso(today, 31)!,
    });

    // 2. End warning candidates: probationEndOn = today + 1 (future-due must NOT be overdue!) and today + 5
    const empDueTomorrow = await createEmployeeWithProbation({
      name: 'Bui Ngay Mai Het Han',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -58)!,
      probationEndOn: addCalendarDaysIso(today, 1)!,
    });
    const empWarn = await createEmployeeWithProbation({
      name: 'Tran Thi Sap Het Han',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -54)!,
      probationEndOn: addCalendarDaysIso(today, 5)!,
    });

    // 3. Due today (daysToEnd = 0) and overdue (daysToEnd = -3) candidates
    const empDueToday = await createEmployeeWithProbation({
      name: 'Do Hom Nay Het Han',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -59)!,
      probationEndOn: today,
    });
    const empOverdue = await createEmployeeWithProbation({
      name: 'Le Van Qua Han',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -62)!,
      probationEndOn: addCalendarDaysIso(today, -3)!,
    });

    // 4. Short 30-day probation outside end warning window (effectiveFrom = today - 10, end = today + 20 -> span 30 <= 35) -> excluded
    await createEmployeeWithProbation({
      name: 'Pham Ngan Han',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -10)!,
      probationEndOn: addCalendarDaysIso(today, 20)!,
    });

    // 4b. Future-dated employment (effectiveFrom > today) -> excluded until start date arrives
    await createEmployeeWithProbation({
      name: 'Do Tuong Lai',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, 5)!,
      probationEndOn: addCalendarDaysIso(today, 45)!,
    });

    // 5. Passed probation employee -> excluded
    const empPassed = await createEmployeeWithProbation({
      name: 'Hoang Da Dat',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -60)!,
      probationEndOn: addCalendarDaysIso(today, -1)!,
    });
    await exec('owner', 'hr.probation.decide', {
      employeeId: empPassed,
      periodStart: addCalendarDaysIso(today, -60)!,
      periodEnd: addCalendarDaysIso(today, -1)!,
      probationEndOn: addCalendarDaysIso(today, -1)!,
      decision: 'pass',
      reviewNote: 'Hoan thanh tot thu viec',
    });

    // 6. Extended probation employee -> remains active tracking extended_until!
    const empExtend = await createEmployeeWithProbation({
      name: 'Vo Gia Han',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -45)!,
      probationEndOn: addCalendarDaysIso(today, -1)!,
    });
    const newExtendedUntil = addCalendarDaysIso(today, 6)!;
    await exec('owner', 'hr.probation.decide', {
      employeeId: empExtend,
      periodStart: addCalendarDaysIso(today, -45)!,
      periodEnd: addCalendarDaysIso(today, -1)!,
      probationEndOn: addCalendarDaysIso(today, -1)!,
      decision: 'extend',
      extendedUntil: newExtendedUntil,
      reviewNote: 'Gia han them 7 ngay de danh gia them',
    });

    const queue = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
      horizonDays: 14,
    });
    expect(queue.totalPending).toBe(6);
    expect(queue.overdueCount).toBe(2);
    expect(queue.endWarningCount).toBe(3);
    expect(queue.day30Count).toBe(1);
    expect(queue.adminChannelReady).toBe(false);

    // Sorted by urgency (due_or_overdue -> end_7d_warning -> day_30_checkin) and milestoneDate asc
    expect(queue.items.map((i) => i.employeeId)).toEqual([
      empOverdue,
      empDueToday,
      empDueTomorrow,
      empWarn,
      empExtend,
      empDay30,
    ]);
    expect(queue.items[0]!.milestone).toBe('due_or_overdue');
    expect(queue.items[0]!.daysRemaining).toBe(-3);
    expect(queue.items[1]!.milestone).toBe('due_or_overdue');
    expect(queue.items[1]!.daysRemaining).toBe(0);
    // Future-due (today + 1) MUST be end_7d_warning, never due_or_overdue
    expect(queue.items[2]!.milestone).toBe('end_7d_warning');
    expect(queue.items[2]!.daysRemaining).toBe(1);
    expect(queue.items[3]!.milestone).toBe('end_7d_warning');
    expect(queue.items[3]!.daysRemaining).toBe(5);
    expect(queue.items[4]!.milestone).toBe('end_7d_warning');
    expect(queue.items[4]!.probationEndOn).toBe(newExtendedUntil);
    expect(queue.items[4]!.milestoneDate).toBe(newExtendedUntil);
    expect(queue.items[5]!.milestone).toBe('day_30_checkin');
    expect(queue.items[5]!.milestoneDate).toBe(addCalendarDaysIso(today, 2)!);
    expect(queue.items[5]!.daysRemaining).toBe(2);

    // Milestone filter returns filtered items while preserving summary counts
    const onlyDay30 = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
      milestone: 'day_30_checkin',
    });
    expect(onlyDay30.totalPending).toBe(6);
    expect(onlyDay30.items).toHaveLength(1);
    expect(onlyDay30.items[0]!.employeeId).toBe(empDay30);

    // Explicit legalEntityId query works cleanly (auditDetail + target validation)
    const entityScopedQueue = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
      legalEntityId,
      horizonDays: 14,
    });
    expect(entityScopedQueue.totalPending).toBe(5);
    expect(entityScopedQueue.items.map((i) => i.employeeId)).toEqual([
      empDueToday,
      empDueTomorrow,
      empWarn,
      empExtend,
      empDay30,
    ]);

    // Stale day-30 candidate from today - 5 (effectiveFrom = today - 35 -> day30 = today - 5):
    // included in default 14d window ([-7d, +14d]) but excluded when horizonDays = 1 ([-1d, +1d]).
    const empDay30Stale = await createEmployeeWithProbation({
      name: 'Nguyen Stale 5 Ngay',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -35)!,
      probationEndOn: addCalendarDaysIso(today, 24)!,
    });
    const wideQueue = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
      horizonDays: 14,
    });
    expect(wideQueue.items.map((i) => i.employeeId)).toContain(empDay30Stale);

    const narrowQueue = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
      horizonDays: 1,
    });
    expect(narrowQueue.items.map((i) => i.employeeId)).toEqual([
      empOverdue,
      empDueToday,
      empDueTomorrow,
    ]);
  });

  it('dispatches PDPL link-only Zalo OA & Slack reminders, deduplicates idempotently, and delivers via worker sweep', async () => {
    const today = vietnamToday();
    const empZalo = await createEmployeeWithProbation({
      name: 'Nguyen Salary 25000000',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -61)!,
      probationEndOn: addCalendarDaysIso(today, -2)!,
    });
    const empFallback = await createEmployeeWithProbation({
      name: 'Tran CCCD 079123456789',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -55)!,
      probationEndOn: addCalendarDaysIso(today, 4)!,
    });

    // Save Zalo OA channel + opt-in mgrZalo; no Slack/Telegram yet -> empFallback should be skippedNoChannel
    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'HR Zalo OA', oaAccessToken: ZALO_OA_TOKEN },
    );
    await exec<HrSelfChatLinkState>('mgrZalo', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });

    // Verify queue recognizes mgrZalo opt-in and adminChannelReady = false (since only zalo_oa exists)
    const queueBefore = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {});
    expect(queueBefore.adminChannelReady).toBe(false);
    expect(queueBefore.items.find((i) => i.employeeId === empZalo)?.hasManagerChatOptIn).toBe(true);
    expect(queueBefore.items.find((i) => i.employeeId === empFallback)?.hasManagerChatOptIn).toBe(false);

    // Dry run queues nothing
    const dryRes = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.candidatesCount).toBe(2);
    expect(dryRes.queuedCount).toBe(0);
    expect(dryRes.skippedNoChannelCount).toBe(1);

    // Live send: empZalo -> Zalo OA manager delivery; empFallback -> skippedNoChannel
    const firstSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {});
    expect(firstSend.dryRun).toBe(false);
    expect(firstSend.candidatesCount).toBe(2);
    expect(firstSend.queuedCount).toBe(1);
    expect(firstSend.deduplicatedCount).toBe(0);
    expect(firstSend.skippedNoChannelCount).toBe(1);
    expect(firstSend.items.find((i) => i.employeeId === empZalo)).toMatchObject({
      queuedChannels: 1,
      deduplicated: false,
      skippedNoChannel: false,
    });
    expect(firstSend.items.find((i) => i.employeeId === empFallback)).toMatchObject({
      queuedChannels: 0,
      deduplicated: false,
      skippedNoChannel: true,
    });

    // Now add Slack org fallback channel & re-send -> empZalo deduplicates, empFallback queues to Slack!
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );
    const secondSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {});
    expect(secondSend.queuedCount).toBe(1);
    expect(secondSend.deduplicatedCount).toBe(1);
    expect(secondSend.skippedNoChannelCount).toBe(0);

    // Third send deduplicates both
    const thirdSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {});
    expect(thirdSend.queuedCount).toBe(0);
    expect(thirdSend.deduplicatedCount).toBe(2);

    // Verify PDPL-safe DB rows: zero employee display names, zero salary/CCCD, valid summary_meta keys, valid dedupe_key & deep link
    const deliveries = await adminPool.query<{
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'probation_milestone_reminder'
       ORDER BY created_at ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(2);

    const allowedKeys = new Set<string>(HR_CHAT_SUMMARY_META_KEYS);
    for (const row of deliveries.rows) {
      expect(Object.keys(row.summary_meta).every((k) => allowedKeys.has(k))).toBe(true);
      const rawJson = JSON.stringify(row.summary_meta);
      expect(rawJson).not.toContain('Nguyen Salary');
      expect(rawJson).not.toContain('25000000');
      expect(rawJson).not.toContain('079123456789');
      expect(rawJson).not.toContain('15500000');
    }

    const zaloDelivery = deliveries.rows.find((d) => d.recipient_user_id === users.mgrZalo)!;
    expect(zaloDelivery.dedupe_key).toBe(
      `prob_rem:${empZalo}:due_or_overdue:${addCalendarDaysIso(today, -2)!}`,
    );
    expect(zaloDelivery.deep_link_path).toBe(`/${orgSlug}/hr/employees?employeeId=${empZalo}&tab=probation`);

    const slackDelivery = deliveries.rows.find((d) => d.recipient_user_id === null)!;
    expect(slackDelivery.dedupe_key).toBe(
      `prob_rem:${empFallback}:end_7d_warning:${addCalendarDaysIso(today, 4)!}`,
    );
    expect(slackDelivery.deep_link_path).toBe(`/${orgSlug}/hr/employees?employeeId=${empFallback}&tab=probation`);

    // Worker sweep delivers both Zalo OA and Slack link-only messages
    const swept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(swept.sent).toBe(2);
    expect(zaloRequests).toHaveLength(1);
    expect(slackRequests).toHaveLength(1);
    expect(zaloRequests[0]!.body).toContain(empZalo);
    expect(zaloRequests[0]!.body).not.toContain('25000000');
    expect(slackRequests[0]!.body).toContain(empFallback);
    expect(slackRequests[0]!.body).not.toContain('079123456789');

    // Also verify Telegram manager opt-in routing & delivery for a day_30_checkin candidate
    const tgCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await exec<HrSelfChatLinkState>('mgrNoOptIn', 'hr.self.chat_link.save', {
      channelId: tgCh.id,
      externalChatId: '555666777',
      consentAccepted: true,
    });
    const empTgDay30 = await createEmployeeWithProbation({
      name: 'Pham Telegram Checkin',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -27)!,
      probationEndOn: addCalendarDaysIso(today, 32)!,
    });
    const tgSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {
      employeeIds: [empTgDay30],
    });
    expect(tgSend.queuedCount).toBe(1);
    tgRequests.length = 0;
    const tgSwept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(tgSwept.sent).toBe(1);
    const tgSent = tgRequests.filter((r) => r.url.endsWith('/sendMessage'));
    expect(tgSent).toHaveLength(1);
    expect(tgSent[0]!.body).toContain(empTgDay30);
    expect(tgSent[0]!.body).toContain('555666777');
    expect(tgSent[0]!.body).not.toContain('Pham Telegram Checkin');
  });

  it('enforces cross-tenant 404, legal-entity scope 403/filtering, and blocks member/viewer with 403', async () => {
    const today = vietnamToday();
    const empA = await createEmployeeWithProbation({
      name: 'Nhan vien LE A',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -57)!,
      probationEndOn: addCalendarDaysIso(today, 2)!,
    });
    await createEmployeeWithProbation({
      name: 'Nhan vien LE B',
      departmentId: deptBId,
      legalEntityId: legalEntityBId,
      effectiveFrom: addCalendarDaysIso(today, -57)!,
      probationEndOn: addCalendarDaysIso(today, 2)!,
    });

    // Member and viewer are rejected with 403 FORBIDDEN
    await expect(query('member', 'hr.probation.due_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.probation.due_queue', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('member', 'hr.probation.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exec('viewer', 'hr.probation.reminders.send', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-tenant legalEntityId -> 404 HR_LEGAL_ENTITY_NOT_FOUND
    await expect(
      query('owner', 'hr.probation.due_queue', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });
    await expect(
      exec('owner', 'hr.probation.reminders.send', { legalEntityId: otherEntityId }),
    ).rejects.toMatchObject({ code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 });

    // LE-scoped context only sees LE A when legalEntityId is omitted (RLS + legalEntityScopeSql),
    // and defense-in-depth ctx_le_scope() refuses LE B with 403 FORBIDDEN.
    const dueQueueDef = hrQueries.find((q) => q.name === 'hr.probation.due_queue')!;
    const remindersSendDef = hrCommands.find((c) => c.name === 'hr.probation.reminders.send')!;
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

      const scopedQueue = (await dueQueueDef.handler(makeQueryCtx(trx), {})) as HrProbationDueQueueView;
      expect(scopedQueue.items.map((i) => i.employeeId)).toEqual([empA]);
      await expect(
        dueQueueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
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
        dueQueueDef.handler(makeQueryCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        remindersSendDef.handler(makeCommandCtx(trx), { legalEntityId: legalEntityBId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });
  });

  it('blocks cross-entity personal manager channel routing when plain-member manager belongs to another legal entity without role_assignment', async () => {
    const today = vietnamToday();
    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'Cross-LE Zalo OA', oaAccessToken: ZALO_OA_TOKEN },
    );

    // mgrNoOptIn is a plain 'member' whose active employee row is in Entity B (and has zero role_assignment rows).
    await exec<HrSelfChatLinkState>('mgrNoOptIn', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });

    // Assign mgrNoOptIn as manager of a department in Entity A and add a due probation employee in Entity A.
    const crossDeptRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Phong Cheo LE', $3) RETURNING id`,
      [orgId, legalEntityId, users.mgrNoOptIn],
    );
    const crossDeptId = crossDeptRes.rows[0]!.id;
    const empInEntityA = await createEmployeeWithProbation({
      name: 'Nhan vien Entity A',
      departmentId: crossDeptId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -59)!,
      probationEndOn: addCalendarDaysIso(today, 0)!,
    });

    try {
      const queue = await query<HrProbationDueQueueView>('owner', 'hr.probation.due_queue', {
        legalEntityId,
      });
      const entry = queue.items.find((i) => i.employeeId === empInEntityA)!;
      expect(entry.managerUserId).toBe(users.mgrNoOptIn);
      expect(entry.hasManagerChatOptIn).toBe(false);

      // Without org Slack/Telegram admin fallback, reminder is skipped rather than leaking Entity A to Entity B manager.
      const blockedSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {
        employeeIds: [empInEntityA],
      });
      expect(blockedSend.queuedCount).toBe(0);
      expect(blockedSend.skippedNoChannelCount).toBe(1);

      // With org Slack fallback enabled, it routes to org admin channel (recipient_user_id = null), never mgrNoOptIn.
      await saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { kind: 'slack', label: 'HR Slack Fallback', webhookUrl: SLACK_URL },
      );
      const fallbackSend = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {
        employeeIds: [empInEntityA],
      });
      expect(fallbackSend.queuedCount).toBe(1);

      const deliveries = await adminPool.query<{ recipient_user_id: string | null }>(
        `SELECT recipient_user_id FROM ludy_hr.chat_delivery WHERE org_id = $1 AND dedupe_key = $2`,
        [orgId, `prob_rem:${empInEntityA}:due_or_overdue:${today}`],
      );
      expect(deliveries.rows).toEqual([{ recipient_user_id: null }]);
    } finally {
      await adminPool.query(
        `UPDATE ludy_hr.payroll_employee
            SET status = 'ended', ended_on = COALESCE(ended_on, CURRENT_DATE), department_id = NULL
          WHERE org_id = $1 AND id = $2`,
        [orgId, empInEntityA],
      );
      await adminPool.query(
        `DELETE FROM ludy_hr.department WHERE org_id = $1 AND id = $2`,
        [orgId, crossDeptId],
      );
    }
  });

  it('queues both reminders when an employee id ends in cccd (NV-0000CCCD) alongside another employee (#13217)', async () => {
    const today = vietnamToday();
    const cccdEmpId = '01950000-0000-7000-8000-00000000cccd';

    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack CCCD Hex', webhookUrl: SLACK_URL },
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES ($1, $2, $3, $4, 'Nhan vien CCCD Hex', 'active', $5)`,
      [orgId, cccdEmpId, legalEntityId, deptAId, users.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment (
         org_id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage,
         probation_role_tier, probation_end_on, probation_wage, created_by
       ) VALUES ($1, $2, $3, $4, 'fixed_term', 'I', 18000000, 'college_or_above', $5, 15500000, $6)`,
      [
        orgId,
        legalEntityId,
        cccdEmpId,
        addCalendarDaysIso(today, -57)!,
        addCalendarDaysIso(today, 2)!,
        users.owner,
      ],
    );

    const otherEmpId = await createEmployeeWithProbation({
      name: 'Nhan vien thu hai',
      departmentId: deptAId,
      legalEntityId,
      effectiveFrom: addCalendarDaysIso(today, -57)!,
      probationEndOn: addCalendarDaysIso(today, 2)!,
    });

    const sent = await exec<HrProbationRemindersResult>('owner', 'hr.probation.reminders.send', {});
    expect(sent.candidatesCount).toBe(2);
    expect(sent.queuedCount).toBe(2);
    expect(sent.skippedNoChannelCount).toBe(0);
    expect(sent.skippedRefusedCount).toBe(0);
    expect(sent.items.map((i) => i.employeeId).sort()).toEqual([cccdEmpId, otherEmpId].sort());

    const deliveries = await adminPool.query<{ dedupe_key: string; summary_meta: Record<string, unknown> }>(
      `SELECT dedupe_key, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'probation_milestone_reminder'
       ORDER BY dedupe_key ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(2);
    const cccdRow = deliveries.rows.find((r) => r.dedupe_key.startsWith(`prob_rem:${cccdEmpId}:`))!;
    expect(String(cccdRow.summary_meta.title)).toContain('(NV-0000CCCD)');
  });
});
