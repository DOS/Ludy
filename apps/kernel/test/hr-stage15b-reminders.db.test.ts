// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15B (S15-2, #7127): Deterministic VN (+07:00) missing-punch attendance reminders and
// L1/HR pending approval digest DB, consent, holiday/weekend/leave skip, dedupe, auth, and sweep tests.
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HrChatRemindersResult, HrSelfChatLinkState } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { type HrChatJobDeps } from '../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  type HrChatDeps,
} from '../src/hr-chat-save.ts';
import { runHrChatRemindersSweep, runHrChatSweep } from '../src/hr-chat-sweep.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Built from pieces so secret scanners never flag synthetic fixture values.
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage15bTestOnly'].join(':');
const SLACK_PATH = ['services', 'T0000000A', 'B0000000B', 'stage15btestsecretxyz'].join('/');
const SLACK_URL = `https://hooks.slack.com/${SLACK_PATH}`;

suite('HR Stage 15B deterministic attendance & approval digest reminders (#7127)', () => {
  const dbName = `ludy_test_hr15b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let legalEntityId = '';
  let deptId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerPool: pg.Pool;
  let workerDb: Db;
  const users: Record<string, string> = {};
  const employees: Record<string, string> = {};

  const vaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([vaultKey]);

  const asUser = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal1' as const,
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown = {}) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ) => withAdmin((c) => c.query<R>(text, params));

  const tgRequests: Array<{ url: string; body: string }> = [];
  const slackRequests: Array<{ url: string; body: string }> = [];

  const mockTelegramFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    tgRequests.push({ url: input, body });
    if (input.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr15b_bot' } }),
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
    return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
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
    slackFetch: mockSlackFetch as typeof fetch,
  });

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
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    for (const key of ['owner', 'l1', 'delegate', 'empOptIn', 'empLeave', 'empNoOptIn', 'viewer']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'hr15b',
        subject: key,
        email: `${key}@hr15b.test`,
        name: `User ${key}`,
      });
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 15B');
    orgId = created.orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'),
              ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [
        orgId,
        users.l1,
        users.delegate,
        users.empOptIn,
        users.empLeave,
        users.empNoOptIn,
        users.viewer,
      ],
    );

    const leRow = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [orgId],
    );
    legalEntityId = leRow.rows[0]!.id;

    const deptRow = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Kho van', $3) RETURNING id`,
      [orgId, legalEntityId, users.l1],
    );
    deptId = deptRow.rows[0]!.id;

    for (const [key, name] of [
      ['l1', 'Tran Quan Ly'],
      ['delegate', 'Pham Thay The'],
      ['empOptIn', 'Nguyen Cham Cong'],
      ['empLeave', 'Le Nghi Phep'],
      ['empNoOptIn', 'Hoang Chua Link'],
    ] as const) {
      const empRes = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_hr.payroll_employee
           (org_id, legal_entity_id, department_id, user_id, display_name, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         RETURNING id`,
        [orgId, legalEntityId, deptId, users[key], name],
      );
      employees[key] = empRes.rows[0]!.id;
    }
  }, 300_000);

  beforeEach(async () => {
    tgRequests.length = 0;
    slackRequests.length = 0;
    await sqlAdmin('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_hr.attendance_log WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_hr.overtime_request WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_hr.org_holiday_override WHERE org_id = $1', [orgId]);
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );
    const activeDelegations = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_hr.approval_delegation WHERE org_id = $1 AND status = 'active'`,
      [orgId],
    );
    for (const del of activeDelegations.rows) {
      await exec('owner', 'hr.approvals.delegation.revoke', { delegationId: del.id });
    }
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('detects VN +07:00 missing clock-in/out punches, skips quiet hours, weekends, holidays, approved leave, and non-opted-in staff', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Bot', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    // Only empOptIn and empLeave opt into Telegram reminders; empNoOptIn does NOT.
    await exec<HrSelfChatLinkState>('empOptIn', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '111222333',
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('empLeave', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '444555666',
      consentAccepted: true,
    });

    // Approved leave for empLeave on Monday 2026-12-07
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-07', '2026-12-07', 'annual_leave', 1, 'approved')`,
      [orgId, legalEntityId, employees.empLeave, deptId],
    );

    // 1) Quiet hours (22:00 +07:00) holds reminders
    const quietRes = await query<HrChatRemindersResult>('owner', 'hr.chat.reminders_preview', {
      atIso: '2026-12-07T22:00:00+07:00',
    });
    expect(quietRes.quietHours).toBe(true);
    expect(quietRes.attendanceCandidates).toBe(0);

    // 2) Sunday weekend (2026-12-06 10:00 +07:00) skips attendance reminders
    const weekendRes = await query<HrChatRemindersResult>('owner', 'hr.chat.reminders_preview', {
      atIso: '2026-12-06T10:00:00+07:00',
    });
    expect(weekendRes.workday).toBe(false);
    expect(weekendRes.attendanceCandidates).toBe(0);

    // 3) Statutory holiday (2026-09-02 10:00 +07:00) & org holiday override skip attendance reminders
    const statHoliday = await query<HrChatRemindersResult>('owner', 'hr.chat.reminders_preview', {
      atIso: '2026-09-02T10:00:00+07:00',
    });
    expect(statHoliday.workday).toBe(false);
    expect(statHoliday.attendanceCandidates).toBe(0);

    await sqlAdmin(
      `INSERT INTO ludy_hr.org_holiday_override
         (org_id, legal_entity_id, override_date, kind, label)
       VALUES ($1, $2, '2026-12-08', 'holiday', 'Ngay thanh lap cong ty')`,
      [orgId, legalEntityId],
    );
    const orgHoliday = await query<HrChatRemindersResult>('owner', 'hr.chat.reminders_preview', {
      atIso: '2026-12-08T10:00:00+07:00',
    });
    expect(orgHoliday.workday).toBe(false);
    expect(orgHoliday.attendanceCandidates).toBe(0);

    // 4) Workday morning 2026-12-07 09:30 +07:00 -> only empOptIn misses clock-in (empLeave on leave, empNoOptIn not opted-in)
    const previewIn = await query<HrChatRemindersResult>('owner', 'hr.chat.reminders_preview', {
      atIso: '2026-12-07T09:30:00+07:00',
    });
    expect(previewIn.workday).toBe(true);
    expect(previewIn.quietHours).toBe(false);
    expect(previewIn.attendanceCandidates).toBe(1);
    expect(previewIn.attendanceQueued).toBe(0);

    const runIn = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-07T09:30:00+07:00',
    });
    expect(runIn.attendanceQueued).toBe(1);
    expect(runIn.deduplicated).toBe(0);

    // Second run same day deduplicates att:2026-12-07:<empId>:in
    const runInDup = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-07T10:00:00+07:00',
    });
    expect(runInDup.attendanceQueued).toBe(0);
    expect(runInDup.deduplicated).toBe(1);

    // 5) empOptIn clocks in without clock-out -> evening 18:00 +07:00 queues att:2026-12-07:<empId>:out
    await sqlAdmin(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, status)
       VALUES ($1, $2, $3, '2026-12-07', '2026-12-07T08:15:00+07:00', 'missing_checkout')`,
      [orgId, legalEntityId, employees.empOptIn],
    );
    const runOut = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-07T18:00:00+07:00',
    });
    expect(runOut.attendanceQueued).toBe(1);

    const rows = await sqlAdmin<{
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT kind, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1
       ORDER BY created_at ASC`,
      [orgId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]!.dedupe_key).toBe(`att:2026-12-07:${employees.empOptIn}:in`);
    expect(rows.rows[1]!.dedupe_key).toBe(`att:2026-12-07:${employees.empOptIn}:out`);
    expect(rows.rows[0]!.deep_link_path).toMatch(/^\/o\/.*\/hr\/my\?tab=checkin$/);
    expect(rows.rows[0]!.summary_meta).toMatchObject({
      event: 'attendance_reminder',
      date: '2026-12-07',
      kind: 'in',
    });

    // Deliver queued reminders through worker sweep
    tgRequests.length = 0;
    const swept = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(swept.sent).toBe(2);
    const sentBodies = tgRequests
      .filter((r) => r.url.endsWith('/sendMessage'))
      .map((r) => r.body);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]).toContain('/hr/my?tab=checkin');
  });

  it('aggregates L1 + active delegated + HR admin pending approvals, deduplicates appr:<date>:<userId>, and delivers via Telegram & Slack', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );

    // L1 manager and active OOO delegate opt in to personal Telegram
    await exec<HrSelfChatLinkState>('l1', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '777888999',
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('delegate', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '222333444',
      consentAccepted: true,
    });

    // Active OOO delegation from L1 -> delegate covering 2026-12-09
    await sqlAdmin(
      `INSERT INTO ludy_hr.approval_delegation
         (org_id, legal_entity_id, delegator_user_id, delegate_user_id, starts_on, ends_on, scope, status)
       VALUES ($1, $2, $3, $4, '2026-12-08', '2026-12-10', 'hr_operational', 'active')`,
      [orgId, legalEntityId, users.l1, users.delegate],
    );

    // 1 pending_l1 leave + 1 pending_final overtime (with sensitive reason text that MUST NOT leak to chat)
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-15', '2026-12-15', 'annual_leave', 1, 'pending_l1', 'Secret luong reason')`,
      [orgId, legalEntityId, employees.empOptIn, deptId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, legal_entity_id, employee_id, department_id, month, work_date, hours, day_type, status, reason)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-09', 2, 'weekday', 'pending_final', 'Secret salary OT')`,
      [orgId, legalEntityId, employees.empOptIn, deptId],
    );

    // Seed morning check-in logs on 2026-12-09 for L1 and delegate so this test isolates approval_digest only.
    await sqlAdmin(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, status)
       VALUES ($1, $2, $3, '2026-12-09', '2026-12-09T08:30:00+07:00', 'missing_checkout'),
              ($1, $2, $4, '2026-12-09', '2026-12-09T08:30:00+07:00', 'missing_checkout')`,
      [orgId, legalEntityId, employees.l1, employees.delegate],
    );

    const runRes = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-09T10:00:00+07:00',
    });
    // Expect 3 approval digests: L1 personal (count=1), delegate personal (count=1), owner via org Slack (count=2)
    expect(runRes.attendanceQueued).toBe(0);
    expect(runRes.approvalDigestCandidates).toBe(3);
    expect(runRes.approvalDigestQueued).toBe(3);

    // Deduplicate on second call same day
    const runDup = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-09T11:00:00+07:00',
    });
    expect(runDup.approvalDigestQueued).toBe(0);
    expect(runDup.deduplicated).toBe(3);

    const digestRows = await sqlAdmin<{
      recipient_user_id: string | null;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT recipient_user_id, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1 AND kind = 'approval_digest'
       ORDER BY dedupe_key ASC`,
      [orgId],
    );
    expect(digestRows.rows).toHaveLength(3);
    for (const row of digestRows.rows) {
      expect(row.deep_link_path).toMatch(/^\/o\/.*\/hr\/attendance\?tab=approvals$/);
      expect(row.summary_meta.event).toBe('approval_digest');
      expect(JSON.stringify(row.summary_meta)).not.toContain('Secret');
      expect(JSON.stringify(row.summary_meta)).not.toContain('luong');
      expect(JSON.stringify(row.summary_meta)).not.toContain('salary');
    }

    const byKey = new Map(digestRows.rows.map((r) => [r.dedupe_key, r]));
    expect(byKey.get(`appr:2026-12-09:${users.l1}`)?.summary_meta.count).toBe(1);
    expect(byKey.get(`appr:2026-12-09:${users.delegate}`)?.summary_meta.count).toBe(1);
    expect(byKey.get(`appr:2026-12-09:${users.owner}`)?.summary_meta.count).toBe(2);
    expect(byKey.get(`appr:2026-12-09:${users.owner}`)?.recipient_user_id).toBeNull();

    // Worker sweep sends both Telegram personal digests and Slack org digest
    tgRequests.length = 0;
    slackRequests.length = 0;
    const sweepRes = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweepRes.sent).toBe(3);
    expect(slackRequests).toHaveLength(1);
    expect(slackRequests[0]!.body).toContain('/hr/attendance?tab=approvals');
    expect(tgRequests.filter((r) => r.url.endsWith('/sendMessage'))).toHaveLength(2);
  });

  it('refuses non-admin callers with FORBIDDEN (403) and blocks when HR app is off (MODULE_OFF)', async () => {
    await expect(query('empOptIn', 'hr.chat.reminders_preview', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(query('viewer', 'hr.chat.reminders_preview', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(exec('empOptIn', 'hr.chat.reminders_run', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(exec('viewer', 'hr.chat.reminders_run', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr'], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );

    await expect(query('owner', 'hr.chat.reminders_preview', {})).rejects.toMatchObject({
      code: 'MODULE_OFF',
    });
    await expect(exec('owner', 'hr.chat.reminders_run', {})).rejects.toMatchObject({
      code: 'MODULE_OFF',
    });
  });

  it('runs unattended reminders sweep -> chat delivery sweep end-to-end and deduplicates repeat runs (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );

    await exec<HrSelfChatLinkState>('empOptIn', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '111222333',
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('l1', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '777888999',
      consentAccepted: true,
    });

    // Pending L1 leave with sensitive text that must NEVER reach chat payload.
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-15', '2026-12-15', 'annual_leave', 1, 'pending_l1', 'Secret luong reason')`,
      [orgId, legalEntityId, employees.empOptIn, deptId],
    );

    const first = await runHrChatRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-12-07T09:30:00+07:00'),
    });
    expect(first.skippedQuietHours).toBe(false);
    expect(first.orgs).toBeGreaterThanOrEqual(1);
    expect(first.attendanceQueued).toBe(2);
    expect(first.approvalDigestQueued).toBe(2);
    expect(first.deduplicated).toBe(0);
    expect(first.failed).toBe(0);

    const deliveries = await sqlAdmin<{
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
    }>(
      `SELECT kind, dedupe_key, deep_link_path, summary_meta
       FROM ludy_hr.chat_delivery
       WHERE org_id = $1
       ORDER BY kind ASC, dedupe_key ASC`,
      [orgId],
    );
    expect(deliveries.rows).toHaveLength(4);
    for (const row of deliveries.rows) {
      expect(JSON.stringify(row.summary_meta)).not.toContain('Secret');
      expect(JSON.stringify(row.summary_meta)).not.toContain('luong');
      if (row.kind === 'attendance_reminder') {
        expect(row.deep_link_path).toMatch(/^\/o\/.*\/hr\/my\?tab=checkin$/);
      } else {
        expect(row.deep_link_path).toMatch(/^\/o\/.*\/hr\/attendance\?tab=approvals$/);
      }
    }

    // Second unattended sweep on the same day must deduplicate cleanly.
    const second = await runHrChatRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-12-07T10:00:00+07:00'),
    });
    expect(second.attendanceQueued).toBe(0);
    expect(second.approvalDigestQueued).toBe(0);
    expect(second.deduplicated).toBeGreaterThanOrEqual(4);
    expect(second.failed).toBe(0);

    // Worker chat delivery sweep sends Telegram + Slack link-only notifications.
    tgRequests.length = 0;
    slackRequests.length = 0;
    const delivered = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(delivered.sent).toBe(4);
    expect(tgRequests.filter((r) => r.url.endsWith('/sendMessage'))).toHaveLength(3);
    expect(slackRequests).toHaveLength(1);
    expect(slackRequests[0]!.body).toContain('/hr/attendance?tab=approvals');
    expect(slackRequests[0]!.body).not.toContain('Secret');
  });

  it('skips quiet hours (22:00 VN) and excludes orgs with HR in apps_off (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await exec<HrSelfChatLinkState>('empOptIn', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '111222333',
      consentAccepted: true,
    });

    // Quiet hours skip without touching due orgs or queuing deliveries.
    const quietTotals = await runHrChatRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-12-07T22:00:00+07:00'),
    });
    expect(quietTotals).toEqual({
      skippedQuietHours: true,
      orgs: 0,
      attendanceQueued: 0,
      approvalDigestQueued: 0,
      deduplicated: 0,
      failed: 0,
      nextCursorOrgId: null,
    });

    const dueBefore = await workerPool.query<{ org_id: string }>(
      'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(200, NULL) ORDER BY org_id ASC',
    );
    expect(dueBefore.rows.map((r) => r.org_id)).toContain(orgId);

    // Disable HR app on orgId -> sweep queues nothing for orgId.
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr'], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );

    const sweepAfterOff = await runHrChatRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-12-07T09:30:00+07:00'),
    });
    expect(sweepAfterOff.skippedQuietHours).toBe(false);
    expect(sweepAfterOff.attendanceQueued).toBe(0);
    expect(sweepAfterOff.approvalDigestQueued).toBe(0);
    expect(sweepAfterOff.failed).toBe(0);
  });

  it('excludes disabled user accounts (disabled_at IS NOT NULL) from channel standing and approval digests (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );

    await exec<HrSelfChatLinkState>('l1', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '777888999',
      consentAccepted: true,
    });
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-15', '2026-12-15', 'annual_leave', 1, 'pending_l1', 'Secret')`,
      [orgId, legalEntityId, employees.empOptIn, deptId],
    );

    await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [users.l1]);
    try {
      const sweepRes = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-07T09:30:00+07:00'),
      });
      expect(sweepRes.failed).toBe(0);
      expect(sweepRes.attendanceQueued).toBe(0);
      // Only active owner gets the approval digest via Slack; disabled l1 receives nothing.
      expect(sweepRes.approvalDigestQueued).toBe(1);

      const deliveries = await sqlAdmin<{ recipient_user_id: string | null }>(
        `SELECT recipient_user_id FROM ludy_hr.chat_delivery WHERE org_id = $1`,
        [orgId],
      );
      expect(deliveries.rows).toHaveLength(1);
      expect(deliveries.rows[0]!.recipient_user_id).toBeNull();

      // If the only enabled channel was saved by a disabled admin, due_orgs excludes the org.
      await sqlAdmin(`DELETE FROM ludy_hr.chat_channel WHERE org_id = $1`, [orgId]);
      await sqlAdmin(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        users.l1,
      ]);
      await sqlAdmin(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'telegram', 'Disabled Admin Bot', true, $2)`,
        [orgId, users.l1],
      );
      const due = await workerPool.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(200, NULL) ORDER BY org_id ASC',
      );
      expect(due.rows.map((r) => r.org_id)).not.toContain(orgId);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [users.l1]);
      await sqlAdmin(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        users.l1,
      ]);
    }
  });

  it('ignores draft shift assignments (publish_status = draft) on non-workdays (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await exec<HrSelfChatLinkState>('empOptIn', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '111222333',
      consentAccepted: true,
    });

    const tplRow = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_hr.shift_template
         (org_id, legal_entity_id, code, name, start_minute, end_minute)
       VALUES ($1, $2, 'CA_SANG', 'Ca sang', 480, 1020)
       RETURNING id`,
      [orgId, legalEntityId],
    );
    const tplId = tplRow.rows[0]!.id;
    const assigned = await exec<{ id: string }>('owner', 'hr.shift.assignment.upsert', {
      legalEntityId,
      employeeId: employees.empOptIn,
      shiftTemplateId: tplId,
      workDate: '2026-12-06',
      publishStatus: 'draft',
    });

    try {
      // Sunday 2026-12-06 with only a draft shift must queue zero attendance reminders.
      const draftRes = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-06T10:00:00+07:00'),
      });
      expect(draftRes.attendanceQueued).toBe(0);

      // Publishing the shift assignment triggers the Sunday shift attendance reminder.
      await exec('owner', 'hr.shift.assignment.upsert', {
        legalEntityId,
        employeeId: employees.empOptIn,
        shiftTemplateId: tplId,
        workDate: '2026-12-06',
        publishStatus: 'published',
      });
      const publishedRes = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-06T10:00:00+07:00'),
      });
      expect(publishedRes.attendanceQueued).toBe(1);
    } finally {
      await exec('owner', 'hr.shift.assignment.delete', { assignmentId: assigned.id }).catch(() => undefined);
      await sqlAdmin('DELETE FROM ludy_hr.shift_template WHERE org_id = $1', [orgId]);
    }
  });

  it('paginates ludy_hr.chat_reminders_due_orgs with p_after_org_id keyset cursor (#7267)', async () => {
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram A', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    const createdB = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 15B B');
    const orgB = createdB.orgId;
    try {
      await sqlAdmin(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'telegram', 'HR Telegram B', true, $2)`,
        [orgB, users.owner],
      );

      const page1 = await workerPool.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(1, NULL) ORDER BY org_id ASC',
      );
      expect(page1.rows).toHaveLength(1);
      const firstOrg = page1.rows[0]!.org_id;

      const page2 = await workerPool.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(1, $1::uuid) ORDER BY org_id ASC',
        [firstOrg],
      );
      expect(page2.rows).toHaveLength(1);
      const secondOrg = page2.rows[0]!.org_id;
      expect(secondOrg > firstOrg).toBe(true);

      const page3 = await workerPool.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(1, $1::uuid) ORDER BY org_id ASC',
        [secondOrg],
      );
      expect(page3.rows).toHaveLength(0);

      expect([firstOrg, secondOrg].sort()).toEqual([orgId, orgB].sort());

      const cursorSweep = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-07T09:30:00+07:00'),
        cursorOrgId: firstOrg,
      });
      expect(cursorSweep.orgs).toBe(1);
      expect(cursorSweep.nextCursorOrgId).toBeNull();
    } finally {
      await sqlAdmin('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgB]);
    }
  });

  it('skips queued delivery at send time when user_account.disabled_at is set before runHrChatSweep (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await exec<HrSelfChatLinkState>('empOptIn', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '111222333',
      consentAccepted: true,
    });

    const queued = await runHrChatRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-12-07T09:30:00+07:00'),
    });
    expect(queued.attendanceQueued).toBe(1);

    await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [users.empOptIn]);
    try {
      tgRequests.length = 0;
      const swept = await runHrChatSweep({ ...jobDeps(), workerDb });
      expect(swept.sent).toBe(0);
      expect(swept.skipped).toBeGreaterThanOrEqual(1);
      expect(tgRequests.filter((r) => r.url.endsWith('/sendMessage'))).toHaveLength(0);

      const rows = await sqlAdmin<{ status: string; last_error_code: string | null }>(
        `SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1`,
        [orgId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]!).toEqual({ status: 'skipped', last_error_code: 'HR_CHAT_CONSENT_REVOKED' });
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [users.empOptIn]);
    }
  });

  it('enforces le_scope so L1 managers and delegates restricted to another legal entity do not receive approval digests (#7267)', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Telegram', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15b', actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'HR Slack', webhookUrl: SLACK_URL },
    );
    await exec<HrSelfChatLinkState>('l1', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '777888999',
      consentAccepted: true,
    });
    await exec<HrSelfChatLinkState>('delegate', 'hr.self.chat_link.save', {
      channelId: tg.id,
      externalChatId: '222333444',
      consentAccepted: true,
    });

    const leBRow = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, created_by)
       VALUES ($1, 'Chi nhanh B', $2)
       RETURNING id`,
      [orgId, users.owner],
    );
    const leB = leBRow.rows[0]!.id;

    // Restrict l1 and delegate to leB only, while deptId & leave_request belong to legalEntityId.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4),
              ($1, $5, 'external_accountant', $3, $4)`,
      [orgId, users.l1, leB, users.owner, users.delegate],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.approval_delegation
         (org_id, legal_entity_id, delegator_user_id, delegate_user_id, starts_on, ends_on, scope, status)
       VALUES ($1, $2, $3, $4, '2026-12-06', '2026-12-10', 'hr_operational', 'active')`,
      [orgId, legalEntityId, users.l1, users.delegate],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request
         (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status)
       VALUES ($1, $2, $3, $4, '2026-12', '2026-12-15', '2026-12-15', 'annual_leave', 1, 'pending_l1')`,
      [orgId, legalEntityId, employees.empOptIn, deptId],
    );
    // Keep l1 and delegate checked-in on 2026-12-07 so only approval_digest is measured.
    await sqlAdmin(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, status)
       VALUES ($1, $2, $3, '2026-12-07', '2026-12-07T08:15:00+07:00', 'missing_checkout'),
              ($1, $2, $4, '2026-12-07', '2026-12-07T08:15:00+07:00', 'missing_checkout')`,
      [orgId, legalEntityId, employees.l1, employees.delegate],
    );

    let deptBId: string | null = null;
    let empBId: string | null = null;
    try {
      const sweepRes = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-07T09:30:00+07:00'),
      });
      // Only owner receives the approval_digest via org Slack; out-of-scope l1 and delegate receive nothing.
      expect(sweepRes.approvalDigestQueued).toBe(1);
      const deliveries = await sqlAdmin<{ recipient_user_id: string | null }>(
        `SELECT recipient_user_id FROM ludy_hr.chat_delivery WHERE org_id = $1 AND kind = 'approval_digest'`,
        [orgId],
      );
      expect(deliveries.rows).toHaveLength(1);
      expect(deliveries.rows[0]!.recipient_user_id).toBeNull();

      // Now clear LE restrictions so l1 and delegate both cover leB, while delegation stays scoped to legalEntityId (LE A).
      // A pending leave in leB/deptB must notify l1 and owner, NOT the LE A-only delegate.
      await sqlAdmin('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1', [orgId]);
      await sqlAdmin('DELETE FROM ludy_hr.chat_delivery WHERE org_id = $1', [orgId]);
      await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgId]);

      const deptBRow = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
         VALUES ($1, $2, 'Kho van B', $3)
         RETURNING id`,
        [orgId, leB, users.l1],
      );
      deptBId = deptBRow.rows[0]!.id;
      const empBRow = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_hr.payroll_employee
           (org_id, legal_entity_id, department_id, user_id, display_name, status)
         VALUES ($1, $2, $3, $4, 'Nhan vien B', 'active')
         RETURNING id`,
        [orgId, leB, deptBId, users.empNoOptIn],
      );
      empBId = empBRow.rows[0]!.id;
      await sqlAdmin(
        `INSERT INTO ludy_hr.leave_request
           (org_id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status)
         VALUES ($1, $2, $3, $4, '2026-12', '2026-12-15', '2026-12-15', 'annual_leave', 1, 'pending_l1')`,
        [orgId, leB, empBId, deptBId],
      );

      const mismatchRes = await runHrChatRemindersSweep({
        runtime: worker,
        workerDb,
        now: new Date('2026-12-07T09:30:00+07:00'),
      });
      expect(mismatchRes.approvalDigestQueued).toBe(2);
      const leBDeliveries = await sqlAdmin<{ recipient_user_id: string | null }>(
        `SELECT recipient_user_id FROM ludy_hr.chat_delivery WHERE org_id = $1 AND kind = 'approval_digest'`,
        [orgId],
      );
      expect(leBDeliveries.rows.map((r) => r.recipient_user_id).sort()).toEqual([users.l1, null].sort());
    } finally {
      await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgId]);
      if (empBId) {
        await sqlAdmin('DELETE FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2', [orgId, empBId]);
      }
      if (deptBId) {
        await sqlAdmin('DELETE FROM ludy_hr.department WHERE org_id = $1 AND id = $2', [orgId, deptBId]);
      }
      await sqlAdmin('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1', [orgId]);
      await sqlAdmin('DELETE FROM ludy_kernel.legal_entity WHERE org_id = $1 AND id = $2', [orgId, leB]);
    }
  });
});
