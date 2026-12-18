// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-4 (#9730): Self-contained PostgreSQL 17 security invariant suite for native HR notifications,
// Web Push, Mobile Native Push, quiet hours, idempotent dedupe, PDPL content-free guards, and RBAC/tenancy/mute/apps_off isolation.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  PUSH_KINDS,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type NativePushTargetsResult,
  type PushTargets,
} from '@ludy/kernel';
import {
  HR_APPROVAL_WAITING_EVENT,
  HR_ATTENDANCE_REMINDER_KIND,
  HR_NOTIFICATION_KINDS,
  HR_PAYSLIP_PUBLISHED_EVENT,
  HR_PAYSLIP_PUBLISHED_KIND,
  HR_SHIFT_PUBLISHED_EVENT,
  HR_TIMESHEET_PUBLISHED_EVENT,
  zMessengerObjectType,
  type HrChatRemindersResult,
  type HrNotificationRemindersSweepResult,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageSystemPostResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { runHrChatJob } from '../../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  type HrChatDeps,
} from '../../src/hr-chat-save.ts';
import { runHrNotificationRemindersSweep } from '../../src/hr-notification-sweep.ts';
import {
  buildNativePushPayload,
  enqueueNativePushes,
  runNativePushJob,
  type NativePushPayload,
  type NativePushSender,
} from '../../src/native-push.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbClient,
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'hr.stage37.invariant' };
const suite = ADMIN ? describe : describe.skip;

const CANARY_EMPLOYEE_NAME = 'Nguyen Van CanarySalary';
const CANARY_GROSS_AMOUNT = '45000000';
const CANARY_NET_AMOUNT = '38500000';
const CANARY_BHXH_AMOUNT = '3150000';
const CANARY_TNCN_AMOUNT = '1200000';
const CANARY_CCCD = '079091001234';
const CANARY_LEAVE_REASON = `Confidential canary gross 50000000 VND net 42000000 BHXH 3150000 TNCN 1200000 CCCD ${CANARY_CCCD}`;

const FORBIDDEN_PDPL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'canary employee name', pattern: /CanarySalary|Nguyen Van Canary/i },
  { label: 'canary leave reason', pattern: /Confidential canary/i },
  { label: 'VND currency marker', pattern: /\bVND\b|₫/i },
  { label: 'salary/gross/net/BHXH/TNCN/CCCD terms', pattern: /\b(salary|gross|net|bhxh|tncn|cccd)\b/i },
  {
    label: 'canary monetary or ID figures',
    pattern: /45000000|38500000|50000000|42000000|3150000|1200000|079091001234/,
  },
];

function assertPdplContentFree(label: string, payload: unknown): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const check of FORBIDDEN_PDPL_PATTERNS) {
    expect(serialized, `${label} leaked ${check.label}`).not.toMatch(check.pattern);
  }
}

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
}

suite('HR Stage 37 S37-4 quiet-hours, dedupe, PDPL content-free, and isolation invariants (#9730)', () => {
  const dbName = `ludy_inv_hr37_pdpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminClient: pg.Client;
  let appRawPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let worker: Runtime;

  let orgA = '';
  let orgASlug = '';
  let orgB = '';
  let leA = '';
  let leAOther = '';
  let deptA = '';
  const users: Record<string, string> = {};
  const sessions: Record<string, string> = {};
  const employees: Record<string, string> = {};

  const asUser = (who: string, overrideSessionId?: string) => ({
    type: 'user' as const,
    userId: users[who]!,
    sessionId: overrideSessionId ?? sessions[who]!,
    aal: 'aal1' as const,
  });

  async function inWorkerSystem<T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await workerPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  async function claimNativePushesForOrg(orgId: string): Promise<Array<{ org_id: string; notification_id: string }>> {
    const { rows } = await workerPool.query<{ org_id: string; notification_id: string }>(
      'SELECT org_id, notification_id FROM ludy_kernel.native_push_claim(100, $1::uuid)',
      [orgId],
    );
    return rows;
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-hr37-app', ludy_worker: 'inv-hr37-worker' }, dbIds);

    const loginUrl = (role: 'ludy_app' | 'ludy_worker', pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds.roleName(role);
      u.password = pw;
      return u.toString();
    };

    adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    appRawPool = createRawPool({ connectionString: loginUrl('ludy_app', 'inv-hr37-app'), max: 2 }, dbIds);
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'inv-hr37-app'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'inv-hr37-worker'), max: 4 }, dbIds);

    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...messengerQueries],
    };
    runtime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
    }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    for (const key of ['ownerA', 'managerA', 'staffA', 'viewerA', 'otherLeA', 'revokeUserA', 'ownerB']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'hr37-inv',
        subject: `${key}-${randomUUID()}`,
        email: `${key}@hr37-inv.test`,
        name: key === 'staffA' ? CANARY_EMPLOYEE_NAME : `User ${key}`,
      });
      sessions[key] = randomUUID();
    }

    const createdA = await createOrg(runtime, asUser('ownerA'), 'Cong ty HR37 Inv A');
    orgA = createdA.orgId;
    orgASlug = createdA.slug;

    const createdB = await createOrg(runtime, asUser('ownerB'), 'Cong ty HR37 Inv B');
    orgB = createdB.orgId;

    const leRes = await adminClient.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
      [orgA],
    );
    leA = leRes.rows[0]!.id;

    const leOtherRes = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1, 'Chi nhanh Khac A', 'branch', $2) RETURNING id`,
      [orgA, users.ownerA],
    );
    leAOther = leOtherRes.rows[0]!.id;

    await adminClient.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member'), ($1, $6, 'member')`,
      [orgA, users.managerA, users.staffA, users.viewerA, users.otherLeA, users.revokeUserA],
    );

    // Restrict otherLeA strictly to leAOther.
    await adminClient.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, users.otherLeA, leAOther, users.ownerA],
    );

    const deptRes = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
       VALUES ($1, $2, 'Ky thuat Inv', $3) RETURNING id`,
      [orgA, leA, users.managerA],
    );
    deptA = deptRes.rows[0]!.id;

    for (const [who, leId, dId, displayName] of [
      ['managerA', leA, deptA, 'Manager A'],
      ['staffA', leA, deptA, CANARY_EMPLOYEE_NAME],
      ['viewerA', leA, deptA, 'Viewer A'],
      ['otherLeA', leAOther, null, 'Other LE Staff A'],
    ] as const) {
      const empRes = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_hr.payroll_employee
           (org_id, legal_entity_id, department_id, user_id, display_name, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         RETURNING id`,
        [orgA, leId, dId, users[who], displayName],
      );
      employees[who] = empRes.rows[0]!.id;
    }

    // Register Web Push + Mobile Native Push devices before notifications are created (n.created_at >= d.created_at).
    for (const who of ['ownerA', 'managerA', 'staffA', 'viewerA', 'otherLeA', 'revokeUserA']) {
      await runtime.execute(
        'kernel.push.subscribe',
        { endpoint: `https://push.example.com/hr37-inv/${who}`, ...browserKeys(), label: `${who} browser` },
        { actor: asUser(who), orgId: orgA },
      );
      await runtime.execute(
        'kernel.native_push.register',
        { platform: 'apns', token: `apns-hr37-inv-${who}-${randomUUID().slice(0, 8)}`, label: `${who} phone` },
        { actor: asUser(who), orgId: orgA },
      );
    }
    await runtime.execute(
      'kernel.native_push.register',
      { platform: 'fcm', token: `fcm-hr37-inv-ownerB-${randomUUID().slice(0, 8)}`, label: 'ownerB phone' },
      { actor: asUser('ownerB'), orgId: orgB },
    );
  }, 180_000);

  afterAll(async () => {
    await appRawPool?.end().catch(() => undefined);
    await appPool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    await adminClient?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('enforces VN quiet hours (21:00-07:00 UTC+7) on both hr.notification.reminders_sweep and hr.chat.reminders_sweep and enqueues deterministically at 09:05 VN', async () => {
    // Configure an enabled Telegram channel + consented employee link so hr.chat.reminders_sweep has a live target.
    const chRes = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
       VALUES ($1, 'telegram', 'Inv Quiet Hours Bot', true, $2)
       RETURNING id`,
      [orgA, users.ownerA],
    );
    const channelId = chRes.rows[0]!.id;
    await adminClient.query(
      `INSERT INTO ludy_hr.member_chat_link
         (org_id, user_id, channel_id, kind, external_chat_id, consent_given_at)
       VALUES ($1, $2, $3, 'telegram', '777111222', now())`,
      [orgA, users.staffA, channelId],
    );

    try {
      const quietTimestamps = [
        '2026-10-15T21:00:00+07:00',
        '2026-10-15T02:30:00+07:00',
        '2026-10-15T06:59:00+07:00',
      ] as const;

      for (const atIso of quietTimestamps) {
        const notifRes = await worker.execute<HrNotificationRemindersSweepResult>(
          'hr.notification.reminders_sweep',
          { atIso },
          { actor: SYSTEM, orgId: orgA },
        );
        expect(notifRes.quietHours, `notif quietHours at ${atIso}`).toBe(true);
        expect(notifRes.notified, `notif notified at ${atIso}`).toBe(0);
        expect(notifRes.candidates, `notif candidates at ${atIso}`).toBe(0);

        const chatRes = await worker.execute<HrChatRemindersResult>(
          'hr.chat.reminders_sweep',
          { atIso },
          { actor: SYSTEM, orgId: orgA },
        );
        expect(chatRes.quietHours, `chat quietHours at ${atIso}`).toBe(true);
        expect(chatRes.attendanceQueued, `chat attendanceQueued at ${atIso}`).toBe(0);
        expect(chatRes.approvalDigestQueued, `chat approvalDigestQueued at ${atIso}`).toBe(0);

        const runnerRes = await runHrNotificationRemindersSweep({
          runtime: worker,
          workerDb,
          now: new Date(atIso),
        });
        expect(runnerRes.skippedQuietHours, `runner quietHours at ${atIso}`).toBe(true);
        expect(runnerRes.notified, `runner notified at ${atIso}`).toBe(0);
      }

      const { rows: quietNotifRows } = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.notification
         WHERE org_id = $1 AND kind = $2`,
        [orgA, HR_ATTENDANCE_REMINDER_KIND],
      );
      expect(quietNotifRows).toHaveLength(0);

      const { rows: quietChatRows } = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_hr.chat_delivery WHERE org_id = $1`,
        [orgA],
      );
      expect(quietChatRows).toHaveLength(0);

      // At 09:05 VN time on Thursday 2026-10-15 (past 09:00 default check-in threshold), both sweeps enqueue deterministically.
      const morningIso = '2026-10-15T09:05:00+07:00';
      const activeNotif = await worker.execute<HrNotificationRemindersSweepResult>(
        'hr.notification.reminders_sweep',
        { atIso: morningIso },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(activeNotif.quietHours).toBe(false);
      expect(activeNotif.workday).toBe(true);
      expect(activeNotif.notified).toBe(3); // managerA, staffA, otherLeA (viewerA excluded)

      const activeChat = await worker.execute<HrChatRemindersResult>(
        'hr.chat.reminders_sweep',
        { atIso: morningIso },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(activeChat.quietHours).toBe(false);
      expect(activeChat.workday).toBe(true);
      expect(activeChat.attendanceQueued).toBe(1); // staffA consented link

      const { rows: morningNotifs } = await adminClient.query<{ user_id: string; dedupe_key: string; detail: unknown }>(
        `SELECT user_id, dedupe_key, detail
         FROM ludy_kernel.notification
         WHERE org_id = $1 AND kind = $2`,
        [orgA, HR_ATTENDANCE_REMINDER_KIND],
      );
      expect(morningNotifs.map((r) => r.user_id).sort()).toEqual(
        [users.managerA, users.staffA, users.otherLeA].sort(),
      );
      for (const row of morningNotifs) {
        expect(row.dedupe_key).toBe('hr_att_reminder:2026-10-15:in');
        expect(row.detail).toEqual({});
      }

      // Idempotent dedupe: re-running hr.notification.reminders_sweep on the same VN day creates 0 new notifications or push claims.
      const firstClaims = await claimNativePushesForOrg(orgA);
      expect(firstClaims).toHaveLength(3);

      const replayNotif = await worker.execute<HrNotificationRemindersSweepResult>(
        'hr.notification.reminders_sweep',
        { atIso: '2026-10-15T09:15:00+07:00' },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(replayNotif.notified).toBe(0);
      expect(replayNotif.deduplicated).toBe(3);

      const { rows: afterReplayRows } = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.notification
         WHERE org_id = $1 AND kind = $2`,
        [orgA, HR_ATTENDANCE_REMINDER_KIND],
      );
      expect(afterReplayRows).toHaveLength(3);
      expect(await claimNativePushesForOrg(orgA)).toEqual([]);

      // Re-running hr.chat.reminders_sweep on the same VN day also deduplicates cleanly.
      const replayChat = await worker.execute<HrChatRemindersResult>(
        'hr.chat.reminders_sweep',
        { atIso: '2026-10-15T09:15:00+07:00' },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(replayChat.attendanceQueued).toBe(0);
      expect(replayChat.deduplicated).toBe(1);
    } finally {
      await adminClient.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgA]);
    }
  });

  it('enforces idempotent dedupe on hr.notification.dispatch and PDPL content-free payloads across all 5 hr.* kinds', async () => {
    // 1. hr.approval_waiting (contains canary leave reason & employee name in source tables).
    const leaveRes = await runtime.execute<{ requestId: string }>(
      'hr.self.leave.request_submit',
      {
        kind: 'annual_leave',
        startOn: '2026-10-22',
        endOn: '2026-10-22',
        days: '1',
        reason: CANARY_LEAVE_REASON,
      },
      { actor: asUser('staffA'), orgId: orgA },
    );
    const { rows: apprEvRows } = await adminClient.query<{ id: string; payload: unknown }>(
      `SELECT id, payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = $2 AND payload ->> 'requestId' = $3
       ORDER BY created_at DESC LIMIT 1`,
      [orgA, HR_APPROVAL_WAITING_EVENT, leaveRes.requestId],
    );
    expect(apprEvRows).toHaveLength(1);
    assertPdplContentFree('outbox hr.approval.waiting', apprEvRows[0]!.payload);

    const apprEventId = apprEvRows[0]!.id;
    const apprFirst = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: apprEventId },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(apprFirst.sent).toBe(2); // ownerA + managerA

    // Replaying hr.notification.dispatch with the same event/dedupe_key creates 0 duplicate notifications or push claims.
    const apprClaimsFirst = await claimNativePushesForOrg(orgA);
    expect(apprClaimsFirst).toHaveLength(2);
    const apprReplay = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: apprEventId },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(apprReplay.sent).toBe(0);
    expect(await claimNativePushesForOrg(orgA)).toEqual([]);

    // 2. hr.timesheet_published.
    const tsPub = await runtime.execute<{ period: { id: string } }>(
      'hr.timesheet_period.publish',
      { legalEntityId: leA, month: '2026-10', notifyEmployees: true },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const { rows: tsEvRows } = await adminClient.query<{ id: string; payload: unknown }>(
      `SELECT id, payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = $2 AND payload ->> 'periodId' = $3
       ORDER BY created_at DESC LIMIT 1`,
      [orgA, HR_TIMESHEET_PUBLISHED_EVENT, tsPub.period.id],
    );
    expect(tsEvRows).toHaveLength(1);
    assertPdplContentFree('outbox hr.timesheet.published', tsEvRows[0]!.payload);
    const tsDispatch = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: tsEvRows[0]!.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(tsDispatch.sent).toBe(2); // managerA + staffA

    // 3. hr.shift_published.
    const tpl = await runtime.execute<{ id: string }>(
      'hr.shift.template.create',
      { legalEntityId: leA, code: 'INV_AM', name: 'Ca sang Inv', startMinute: 480, endMinute: 1020 },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    await adminClient.query(
      `INSERT INTO ludy_hr.shift_assignment
         (org_id, legal_entity_id, employee_id, department_id, shift_template_id, work_date, publish_status)
       VALUES ($1, $2, $3, $4, $5, '2026-10-19', 'draft')`,
      [orgA, leA, employees.staffA, deptA, tpl.id],
    );
    await runtime.execute(
      'hr.shift.roster.publish',
      { legalEntityId: leA, weekStart: '2026-10-19', notifyChat: false },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const { rows: shiftEvRows } = await adminClient.query<{ id: string; payload: unknown }>(
      `SELECT id, payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = $2 AND payload ->> 'weekStart' = '2026-10-19'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA, HR_SHIFT_PUBLISHED_EVENT],
    );
    expect(shiftEvRows).toHaveLength(1);
    assertPdplContentFree('outbox hr.shift.published', shiftEvRows[0]!.payload);
    const shiftDispatch = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: shiftEvRows[0]!.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(shiftDispatch.sent).toBe(1); // staffA

    // 4. hr.payslip_published (seed an approved payroll run with canary gross/net/BHXH/TNCN numbers).
    const payrollRunId = randomUUID();
    const payrollLineId = randomUUID();
    await adminClient.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days)
       VALUES ($1, $2, $3, '2026-10', 'draft', 26)`,
      [orgA, payrollRunId, leA],
    );
    await adminClient.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, id, run_id, employee_id, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES ($1, $2, $3, $4, $5, $6, 4500000, 200000, $5, $7, $8, $5)`,
      [
        orgA,
        payrollLineId,
        payrollRunId,
        employees.staffA,
        CANARY_GROSS_AMOUNT,
        CANARY_BHXH_AMOUNT,
        CANARY_TNCN_AMOUNT,
        CANARY_NET_AMOUNT,
      ],
    );
    await adminClient.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved', approved_by = $1, approved_at = pg_catalog.now(), approval = '{}'::jsonb
        WHERE org_id = $2 AND id = $3`,
      [users.ownerA, orgA, payrollRunId],
    );
    const { rows: payEvRows } = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
       VALUES ($1, $2, $3::jsonb, 'system')
       RETURNING id`,
      [orgA, HR_PAYSLIP_PUBLISHED_EVENT, JSON.stringify({ runId: payrollRunId, legalEntityId: leA })],
    );
    const payEventId = payEvRows[0]!.id;
    const payDispatch = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: payEventId },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(payDispatch.sent).toBe(1); // staffA

    // Replaying payslip dispatch is also idempotent.
    expect(
      await worker.execute<{ sent: number }>(
        'hr.notification.dispatch',
        { eventId: payEventId },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).toEqual({ sent: 0 });

    // Verify ALL 5 hr.* kinds exist in ludy_kernel.notification with detail = {} and pass PDPL content-free assertions across
    // notification.detail, buildNativePushPayload(...), kernel.push.targets, and runNativePushJob payloads.
    const { rows: allHrNotifs } = await adminClient.query<{
      id: string;
      kind: (typeof HR_NOTIFICATION_KINDS)[number];
      subject_id: string | null;
      detail: Record<string, unknown>;
    }>(
      `SELECT id, kind, subject_id, detail
       FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = ANY($2::text[])
       ORDER BY created_at ASC, id ASC`,
      [orgA, [...HR_NOTIFICATION_KINDS]],
    );

    const seenKinds = new Set(allHrNotifs.map((n) => n.kind));
    expect([...seenKinds].sort()).toEqual([...HR_NOTIFICATION_KINDS].sort());

    const deliveredPayloads: NativePushPayload[] = [];
    const sender: NativePushSender = {
      id: 'hr37-pdpl-check-sender',
      send: async (_target, payload) => {
        deliveredPayloads.push(payload);
        return 'sent';
      },
    };

    for (const kind of HR_NOTIFICATION_KINDS) {
      const sample = allHrNotifs.find((n) => n.kind === kind);
      expect(sample, `missing notification row for ${kind}`).toBeDefined();
      expect(sample!.detail, `detail must be empty for ${kind}`).toEqual({});
      assertPdplContentFree(`notification.detail (${kind})`, sample!.detail);

      const builtPayload = buildNativePushPayload(kind, orgASlug, sample!.subject_id);
      assertPdplContentFree(`buildNativePushPayload (${kind})`, builtPayload);
      expect(builtPayload.kind).toBe(kind);
      expect(builtPayload.orgSlug).toBe(orgASlug);

      const webTargets = await worker.query<PushTargets | null>(
        'kernel.push.targets',
        { notificationId: sample!.id },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(webTargets, `kernel.push.targets for ${kind}`).not.toBeNull();
      expect(webTargets!.line).toBe(PUSH_KINDS.get(kind)?.line);
      assertPdplContentFree(`kernel.push.targets (${kind})`, {
        line: webTargets!.line,
        path: webTargets!.path,
        tag: webTargets!.tag,
      });

      const delivered = await runNativePushJob({
        runtime: worker,
        sender,
        orgId: orgA,
        notificationId: sample!.id,
      });
      expect(delivered.sent, `runNativePushJob sent for ${kind}`).toBe(1);
    }

    expect(deliveredPayloads).toHaveLength(HR_NOTIFICATION_KINDS.length);
    for (const payload of deliveredPayloads) {
      assertPdplContentFree(`delivered NativePushPayload (${payload.kind})`, payload);
    }

    // Worker reminder snapshot SQL helper must also omit employee names, CCCD, and salary fields.
    const snap = await inWorkerSystem(orgA, async (c) => {
      const { rows } = await c.query<{ snap: unknown }>(
        `SELECT ludy_hr.notification_reminders_snapshot('2026-10-15'::date) AS snap`,
      );
      return rows[0]?.snap;
    });
    assertPdplContentFree('ludy_hr.notification_reminders_snapshot', snap);
  });

  it('blocks native_push_claim, native_push_targets, and kernel.push.targets on viewer demotion, cross-org, LE scope, mute, revoked mobile session, and apps_off', async () => {
    // Drain any unclaimed prior notifications so claim counts below are exact.
    await claimNativePushesForOrg(orgA);

    const insertUnreadHrNotif = async (opts: {
      orgId: string;
      userId: string;
      kind?: (typeof HR_NOTIFICATION_KINDS)[number];
      legalEntityId: string;
      subjectId?: string;
    }): Promise<string> => {
      const subjectId = opts.subjectId ?? randomUUID();
      const kind = opts.kind ?? HR_PAYSLIP_PUBLISHED_KIND;
      const { rows } = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_kernel.notification
           (org_id, user_id, kind, dedupe_key, subject_type, subject_id, legal_entity_id, detail)
         VALUES ($1, $2, $3, $4, 'hr.payroll_run', $5, $6, '{}'::jsonb)
         RETURNING id`,
        [opts.orgId, opts.userId, kind, `inv_iso:${kind}:${randomUUID()}`, subjectId, opts.legalEntityId],
      );
      return rows[0]!.id;
    };

    const sqlNativeTargets = async (orgId: string, notificationId: string) =>
      inWorkerSystem(orgId, async (c) => {
        const { rows } = await c.query<{ device_id: string; session_valid: boolean }>(
          'SELECT device_id, session_valid FROM ludy_kernel.native_push_targets($1::uuid, false)',
          [notificationId],
        );
        return rows;
      });

    // 1. Viewer demotion blocks native_push_claim, native_push_targets, kernel.native_push.targets, and kernel.push.targets.
    const viewerDemoteNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.staffA!,
      legalEntityId: leA,
    });
    await adminClient.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
      [orgA, users.staffA],
    );
    try {
      expect(await claimNativePushesForOrg(orgA)).toEqual([]);
      expect(await sqlNativeTargets(orgA, viewerDemoteNotif)).toEqual([]);
      expect(
        await worker.query<NativePushTargetsResult | null>(
          'kernel.native_push.targets',
          { notificationId: viewerDemoteNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
      expect(
        await worker.query<PushTargets | null>(
          'kernel.push.targets',
          { notificationId: viewerDemoteNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
    } finally {
      await adminClient.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
        [orgA, users.staffA],
      );
    }

    // 2. Cross-org isolation: orgB cannot claim or resolve orgA's notification.
    expect(await claimNativePushesForOrg(orgB)).toEqual([]);
    expect(await sqlNativeTargets(orgB, viewerDemoteNotif)).toEqual([]);
    expect(
      await worker.query<NativePushTargetsResult | null>(
        'kernel.native_push.targets',
        { notificationId: viewerDemoteNotif },
        { actor: SYSTEM, orgId: orgB },
      ),
    ).toBeNull();
    expect(
      await worker.query<PushTargets | null>(
        'kernel.push.targets',
        { notificationId: viewerDemoteNotif },
        { actor: SYSTEM, orgId: orgB },
      ),
    ).toBeNull();

    // Drain viewerDemoteNotif now that staffA is restored.
    expect((await claimNativePushesForOrg(orgA)).map((r) => r.notification_id)).toEqual([viewerDemoteNotif]);

    // 3. Legal Entity (LE) scope: otherLeA is restricted to leAOther, so a notification on leA is blocked.
    const outOfLeNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.otherLeA!,
      legalEntityId: leA,
    });
    expect(await sqlNativeTargets(orgA, outOfLeNotif)).toEqual([]);
    expect(
      await worker.query<NativePushTargetsResult | null>(
        'kernel.native_push.targets',
        { notificationId: outOfLeNotif },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).toBeNull();
    expect(
      await worker.query<PushTargets | null>(
        'kernel.push.targets',
        { notificationId: outOfLeNotif },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).toBeNull();

    // In-scope LE notification for otherLeA resolves cleanly.
    const inLeNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.otherLeA!,
      legalEntityId: leAOther,
    });
    expect(await sqlNativeTargets(orgA, inLeNotif)).toHaveLength(1);
    expect(
      await worker.query<PushTargets | null>(
        'kernel.push.targets',
        { notificationId: inLeNotif },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).not.toBeNull();
    await claimNativePushesForOrg(orgA);

    // 4. notification_mute blocks native_push_claim, native_push_targets, kernel.native_push.targets, and kernel.push.targets.
    const mutedNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.staffA!,
      kind: HR_PAYSLIP_PUBLISHED_KIND,
      legalEntityId: leA,
    });
    await runtime.execute(
      'kernel.notification.mute',
      { kind: HR_PAYSLIP_PUBLISHED_KIND, muted: true },
      { actor: asUser('staffA'), orgId: orgA },
    );
    try {
      expect(await claimNativePushesForOrg(orgA)).toEqual([]);
      expect(await sqlNativeTargets(orgA, mutedNotif)).toEqual([]);
      expect(
        await worker.query<NativePushTargetsResult | null>(
          'kernel.native_push.targets',
          { notificationId: mutedNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
      expect(
        await worker.query<PushTargets | null>(
          'kernel.push.targets',
          { notificationId: mutedNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
    } finally {
      await runtime.execute(
        'kernel.notification.mute',
        { kind: HR_PAYSLIP_PUBLISHED_KIND, muted: false },
        { actor: asUser('staffA'), orgId: orgA },
      );
    }
    await claimNativePushesForOrg(orgA);

    // 5. Revoked mobile session blocks native_push_claim and native_push_targets.
    // Confirm revokeUserA has real active session rows created through the session_check path before revoking.
    const { rows: preRevokeAuth } = await adminClient.query<{ status: string }>(
      `SELECT status FROM ludy_kernel.auth_session WHERE user_id = $1 AND session_id = $2`,
      [users.revokeUserA, sessions.revokeUserA],
    );
    expect(preRevokeAuth).toEqual([{ status: 'active' }]);
    const { rows: preRevokeOrg } = await adminClient.query<{ status: string }>(
      `SELECT status FROM ludy_kernel.auth_session_org WHERE org_id = $1 AND user_id = $2 AND session_id = $3`,
      [orgA, users.revokeUserA, sessions.revokeUserA],
    );
    expect(preRevokeOrg).toEqual([{ status: 'active' }]);

    await runtime.execute(
      'kernel.session.revoke',
      { userId: users.revokeUserA!, sessionId: sessions.revokeUserA! },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const { rows: postRevokeOrg } = await adminClient.query<{ status: string }>(
      `SELECT status FROM ludy_kernel.auth_session_org WHERE org_id = $1 AND user_id = $2 AND session_id = $3`,
      [orgA, users.revokeUserA, sessions.revokeUserA],
    );
    expect(postRevokeOrg).toEqual([{ status: 'revoked' }]);

    const revokedNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.revokeUserA!,
      legalEntityId: leA,
    });
    expect(await claimNativePushesForOrg(orgA)).toEqual([]);
    expect(await sqlNativeTargets(orgA, revokedNotif)).toEqual([]);
    expect(
      await worker.query<NativePushTargetsResult | null>(
        'kernel.native_push.targets',
        { notificationId: revokedNotif },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).toBeNull();
    // Re-registering on the revoked session must fail closed (401 SESSION_REVOKED_IN_ORG).
    await expect(
      runtime.execute(
        'kernel.native_push.register',
        { platform: 'apns', token: `apns-revoked-retry-${randomUUID()}` },
        { actor: asUser('revokeUserA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 401, code: 'SESSION_REVOKED_IN_ORG' });

    // 6. apps_off = ['hr'] blocks native_push_claim, native_push_targets, kernel.native_push.targets, kernel.push.targets, and hr.notification.reminders_sweep.
    const appsOffNotif = await insertUnreadHrNotif({
      orgId: orgA,
      userId: users.staffA!,
      legalEntityId: leA,
    });
    await adminClient.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgA],
    );
    try {
      expect(await claimNativePushesForOrg(orgA)).toEqual([]);
      expect(
        await enqueueNativePushes(
          { send: async () => 'unexpected' },
          workerDb,
          50,
          orgA,
        ),
      ).toBe(0);
      expect(await sqlNativeTargets(orgA, appsOffNotif)).toEqual([]);
      expect(
        await worker.query<NativePushTargetsResult | null>(
          'kernel.native_push.targets',
          { notificationId: appsOffNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
      expect(
        await worker.query<PushTargets | null>(
          'kernel.push.targets',
          { notificationId: appsOffNotif },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).toBeNull();
      await expect(
        worker.execute(
          'hr.notification.reminders_sweep',
          { atIso: '2026-10-16T09:05:00+07:00' },
          { actor: SYSTEM, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    } finally {
      await adminClient.query(
        `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
        [orgA],
      );
    }

    // 7. Worker-only SECURITY DEFINER ACLs on HR notification helpers reject ludy_app and non-context worker calls.
    await expect(
      appRawPool.query('SELECT * FROM ludy_hr.notification_reminders_due_orgs(10, NULL)'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      appRawPool.query(`SELECT ludy_hr.notification_reminders_snapshot('2026-10-15'::date)`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      appRawPool.query(`SELECT * FROM ludy_hr.notification_approval_recipients('leave', $1::uuid)`, [randomUUID()]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      appRawPool.query(`SELECT * FROM ludy_hr.notification_publish_recipients('payslip_published', $1::uuid)`, [
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      workerPool.query(`SELECT ludy_hr.notification_reminders_snapshot('2026-10-15'::date)`),
    ).rejects.toMatchObject({ code: '42501', message: 'NO_CONTEXT' });
  });

  it('enforces Stage 37 S37-2 Messenger system_post dedupe, PDPL group refusals, salary-object DB CHECKs, private saved_by standing, and cross-org isolation', async () => {
    const adminA = await upsertIdentity(appDb, {
      issuer: 'hr37-inv',
      subject: `adminA-${randomUUID()}`,
      email: `adminA-${randomUUID().slice(0, 8)}@hr37-inv.test`,
      name: 'Admin A',
    });
    const adminASession = randomUUID();
    const asAdminA = {
      type: 'user' as const,
      userId: adminA,
      sessionId: adminASession,
      aal: 'aal1' as const,
    };
    await adminClient.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [orgA, adminA],
    );

    const hrChatDepsNoBroker = (): HrChatDeps => ({
      runtime,
      broker: null,
      publicUrl: 'https://app.ludy.vn',
      saves: new HrChatSaveBudget(100),
      tests: new HrChatTestBudget(100),
    });

    // 1. Native ludy_messenger HR channel delivery + messenger.message.system_post idempotent dedupe + PDPL content-free body.
    const publicHrCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'hr-inv-alerts', slug: `hr-inv-alerts-${randomUUID().slice(0, 6)}` },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const savedHrCh = await saveHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId: orgA, orgSlug: orgASlug, actor: asUser('ownerA'), role: 'owner' },
      { kind: 'ludy_messenger', label: 'Inv HR Messenger', messengerChannelId: publicHrCh.id },
    );
    expect(savedHrCh.kind).toBe('ludy_messenger');
    expect(savedHrCh.messengerChannelId).toBe(publicHrCh.id);

    const safeQueued = await runtime.execute<{ deliveryId: string }>(
      'hr.chat.enqueue',
      {
        channelId: savedHrCh.id,
        kind: 'approval_digest',
        dedupeKey: `inv-msg-safe:${randomUUID()}`,
        deepLinkPath: '/hr/attendance?tab=approvals',
        summaryMeta: { event: 'approval_digest', title: 'Ludy HR: Pending approval digest' },
      },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(
      await runHrChatJob(
        { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
        { orgId: orgA, id: safeQueued.deliveryId },
      ),
    ).toBe('sent');

    const listedAfterSend = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: publicHrCh.id, limit: 20 },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(listedAfterSend.items).toHaveLength(1);
    const postedMsg = listedAfterSend.items[0]!;
    expect(postedMsg.senderKind).toBe('system');
    expect(postedMsg.authorUserId).toBeNull();
    assertPdplContentFree('ludy_messenger HR system message', postedMsg.body);

    // Re-running messenger.message.system_post with the same clientIdempotencyKey produces 0 duplicate posts.
    const idempKey = `hr-chat:${safeQueued.deliveryId}`;
    const replayPost = await worker.execute<MessengerMessageSystemPostResult>(
      'messenger.message.system_post',
      {
        channelId: publicHrCh.id,
        body: 'Duplicate replay must not insert a second row',
        clientIdempotencyKey: idempKey,
      },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(replayPost.deduplicated).toBe(true);
    expect(replayPost.message.id).toBe(postedMsg.id);

    const listedAfterReplay = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: publicHrCh.id, limit: 20 },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(listedAfterReplay.items).toHaveLength(1);

    // Non-system actors cannot invoke messenger.message.system_post.
    for (const actor of [asUser('ownerA'), asAdminA, asUser('staffA')]) {
      await expect(
        runtime.execute(
          'messenger.message.system_post',
          { channelId: publicHrCh.id, body: 'Unauthorized spoofed system post' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 2. PDPL fail-closed refusal (HR_CHAT_PDPL_FORBIDDEN_FIELD) on payslip_published and salary/PII payloads targeting group ludy_messenger.
    await expect(
      runtime.execute(
        'hr.chat.enqueue',
        {
          channelId: savedHrCh.id,
          kind: 'payslip_published',
          dedupeKey: `inv-pdpl-payslip:${randomUUID()}`,
          deepLinkPath: '/hr/my?tab=payslips',
          summaryMeta: { event: 'payslip_published', title: 'Ludy HR: Payslip ready' },
        },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', status: 422 });

    await expect(
      runtime.execute(
        'hr.chat.enqueue',
        {
          channelId: savedHrCh.id,
          kind: 'probation_milestone_reminder',
          dedupeKey: `inv-pdpl-salary:${randomUUID()}`,
          deepLinkPath: '/hr/employees',
          summaryMeta: {
            event: 'probation_milestone_reminder',
            employee_name: CANARY_EMPLOYEE_NAME,
            gross: CANARY_GROSS_AMOUNT,
            title: `Ludy HR: ${CANARY_NET_AMOUNT} VND`,
          },
        },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', status: 422 });

    // Worker-level fail-closed guard even if payslip_published or salary/PII row is inserted directly in DB.
    const directPayslipRes = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_hr.chat_delivery
         (org_id, channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status)
       VALUES ($1, $2, NULL, 'payslip_published', $3, '/hr/my?tab=payslips',
               '{"event":"payslip_published","title":"Ludy HR: Notice"}'::jsonb, 'queued')
       RETURNING id`,
      [orgA, savedHrCh.id, `inv-direct-payslip:${randomUUID()}`],
    );
    const directPayslipId = directPayslipRes.rows[0]!.id;
    expect(
      await runHrChatJob(
        { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
        { orgId: orgA, id: directPayslipId },
      ),
    ).toBe('skipped');
    const directPayslipRow = await adminClient.query<{ status: string; last_error_code: string | null }>(
      'SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgA, directPayslipId],
    );
    expect(directPayslipRow.rows[0]).toEqual({
      status: 'skipped',
      last_error_code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD',
    });

    const directPersonalRes = await adminClient.query<{ id: string }>(
      `INSERT INTO ludy_hr.chat_delivery
         (org_id, channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status)
       VALUES ($1, $2, $3, 'attendance_reminder', $4, '/hr/my?tab=checkin',
               '{"event":"attendance_reminder","title":"Ludy HR: Reminder"}'::jsonb, 'queued')
       RETURNING id`,
      [orgA, savedHrCh.id, users.staffA, `inv-direct-personal:${randomUUID()}`],
    );
    const directPersonalId = directPersonalRes.rows[0]!.id;
    expect(
      await runHrChatJob(
        { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
        { orgId: orgA, id: directPersonalId },
      ),
    ).toBe('skipped');
    const directPersonalRow = await adminClient.query<{ status: string; last_error_code: string | null }>(
      'SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgA, directPersonalId],
    );
    expect(directPersonalRow.rows[0]).toEqual({
      status: 'skipped',
      last_error_code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD',
    });

    // Neither blocked delivery may write to ludy_messenger.message (still only the 1 safe message).
    const listedAfterBlocks = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: publicHrCh.id, limit: 20 },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(listedAfterBlocks.items).toHaveLength(1);

    // 3. DB CHECK refusals on ludy_messenger.{channel,message}.object_type and channel_hr_leave_private_ck.
    for (const forbidden of ['hr_payslip', 'hr_payroll_run', 'hr_salary', 'hr_contract'] as const) {
      expect(zMessengerObjectType.safeParse(forbidden).success, `${forbidden} zod`).toBe(false);
      await expect(
        adminClient.query(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, object_type, object_id)
           VALUES ($1, 'public', 'Forbidden HR Object', $2, $3)`,
          [orgA, forbidden, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        adminClient.query(
          `INSERT INTO ludy_messenger.message (org_id, channel_id, sender_kind, body, object_type, object_id)
           VALUES ($1, $2, 'system', 'Forbidden HR Msg', $3, $4)`,
          [orgA, publicHrCh.id, forbidden, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }

    // channel_hr_leave_private_ck: hr_leave_request channels MUST be private (public refused at both contract & DB CHECK).
    await expect(
      runtime.execute(
        'messenger.channel.create',
        {
          kind: 'public',
          name: 'Public leave refused',
          objectType: 'hr_leave_request',
          objectId: randomUUID(),
        },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    await expect(
      adminClient.query(
        `INSERT INTO ludy_messenger.channel (org_id, kind, name, object_type, object_id)
         VALUES ($1, 'public', 'Public leave SQL refused', 'hr_leave_request', $2)`,
        [orgA, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const privateLeaveCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      {
        kind: 'private',
        name: 'Private leave thread',
        objectType: 'hr_leave_request',
        objectId: randomUUID(),
      },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(privateLeaveCh.kind).toBe('private');
    expect(privateLeaveCh.objectType).toBe('hr_leave_request');

    // Pairing CHECK on ludy_hr.chat_channel: kind='ludy_messenger' <=> messenger_channel_id IS NOT NULL.
    await expect(
      adminClient.query(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by, messenger_channel_id)
         VALUES ($1, 'ludy_messenger', 'Null target refused', true, $2, NULL)`,
        [orgA, users.ownerA],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 4. Private Messenger channel saved_by standing, unauthorized binding/post blocking, and cross-org isolation.
    const staffPrivateCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'staff-private-inv', slug: `staff-priv-${randomUUID().slice(0, 6)}` },
      { actor: asUser('staffA'), orgId: orgA },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId: orgA, orgSlug: orgASlug, actor: asAdminA, role: 'admin' },
        { kind: 'ludy_messenger', label: 'Unauthorized private bind', messengerChannelId: staffPrivateCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND', status: 404 });

    // Cross-org binding and cross-org system_post must fail closed.
    const orgBCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'org-b-hr', slug: `org-b-hr-${randomUUID().slice(0, 6)}` },
      { actor: asUser('ownerB'), orgId: orgB },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId: orgA, orgSlug: orgASlug, actor: asUser('ownerA'), role: 'owner' },
        { kind: 'ludy_messenger', label: 'Cross-org bind refused', messengerChannelId: orgBCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND', status: 404 });

    await expect(
      worker.execute(
        'messenger.message.system_post',
        { channelId: orgBCh.id, body: 'Cross-org intrusion attempt' },
        { actor: SYSTEM, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    const orgBMsgs = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: orgBCh.id, limit: 20 },
      { actor: asUser('ownerB'), orgId: orgB },
    );
    expect(orgBMsgs.items).toHaveLength(0);

    // Private channel delivery stops immediately when saved_by (adminA) leaves the private channel.
    const privStandingCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      {
        kind: 'private',
        name: 'hr-priv-standing-inv',
        slug: `hr-priv-stand-${randomUUID().slice(0, 6)}`,
        memberIds: [adminA],
      },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const savedPrivHr = await saveHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId: orgA, orgSlug: orgASlug, actor: asAdminA, role: 'admin' },
      { kind: 'ludy_messenger', label: 'Private HR Inv', messengerChannelId: privStandingCh.id },
    );
    const privQueued = await runtime.execute<{ deliveryId: string }>(
      'hr.chat.enqueue',
      {
        channelId: savedPrivHr.id,
        kind: 'approval_digest',
        dedupeKey: `inv-priv-left:${randomUUID()}`,
        deepLinkPath: '/hr/attendance?tab=approvals',
        summaryMeta: { event: 'approval_digest', title: 'Ludy HR: Pending approval' },
      },
      { actor: asAdminA, orgId: orgA },
    );

    // Remove adminA (saved_by) from the private channel before worker runs.
    await runtime.execute(
      'messenger.member.remove',
      { channelId: privStandingCh.id, userId: adminA },
      { actor: asUser('ownerA'), orgId: orgA },
    );

    // Worker-only chat_delivery_context_v2 marks channel_standing = false and runHrChatJob skips cleanly.
    const ctxRows = await inWorkerSystem(orgA, async (c) => {
      const { rows } = await c.query<{ channel_standing: boolean }>(
        'SELECT channel_standing FROM ludy_hr.chat_delivery_context_v2($1::uuid)',
        [privQueued.deliveryId],
      );
      return rows;
    });
    expect(ctxRows[0]?.channel_standing).toBe(false);

    expect(
      await runHrChatJob(
        { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
        { orgId: orgA, id: privQueued.deliveryId },
      ),
    ).toBe('skipped');

    const privDelAfter = await adminClient.query<{ status: string; last_error_code: string | null }>(
      'SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgA, privQueued.deliveryId],
    );
    expect(privDelAfter.rows[0]).toEqual({
      status: 'skipped',
      last_error_code: 'CHAT_ALERT_OWNER_LEFT',
    });

    const privMsgsAfter = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: privStandingCh.id, limit: 20 },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(privMsgsAfter.items).toHaveLength(0);

    // Worker-only ACL on ludy_hr.chat_delivery_context_v2(uuid).
    await expect(
      appRawPool.query('SELECT * FROM ludy_hr.chat_delivery_context_v2($1::uuid)', [privQueued.deliveryId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      workerPool.query('SELECT * FROM ludy_hr.chat_delivery_context_v2($1::uuid)', [privQueued.deliveryId]),
    ).rejects.toMatchObject({ code: '42501', message: 'NO_CONTEXT' });
  });
});
