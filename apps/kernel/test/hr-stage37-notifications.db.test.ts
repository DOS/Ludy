// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-1 (#9727): End-to-end PostgreSQL 17 tests for native HR notifications (In-App, Web Push, and Mobile Push).
// Verifies strictly content-free PDPL-safe payloads, dedupe, quiet hours, hr app-off suppression, viewer/LE-scope
// enforcement, and worker-only SECURITY DEFINER ACLs without requiring any external chat broker.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PUSH_KINDS,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type PushTargets,
} from '@ludy/kernel';
import {
  HR_APPROVAL_WAITING_EVENT,
  HR_APPROVAL_WAITING_KIND,
  HR_ATTENDANCE_REMINDER_EVENT,
  HR_ATTENDANCE_REMINDER_KIND,
  HR_PAYSLIP_PUBLISHED_EVENT,
  HR_PAYSLIP_PUBLISHED_KIND,
  HR_SHIFT_PUBLISHED_EVENT,
  HR_SHIFT_PUBLISHED_KIND,
  HR_TIMESHEET_PUBLISHED_EVENT,
  HR_TIMESHEET_PUBLISHED_KIND,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { runHrNotificationRemindersSweep } from '../src/hr-notification-sweep.ts';
import {
  enqueueNativePushes,
  runNativePushJob,
  type NativePushPayload,
  type NativePushSender,
} from '../src/native-push.ts';
import { NOTIFY_COMMANDS } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'hr.stage37.test' };
const suite = ADMIN ? describe : describe.skip;

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
}

suite('HR Stage 37 S37-1 native notifications, Web Push, and Mobile Push (#9727)', () => {
  const dbName = `ludy_test_hr37_notif_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  let orgId = '';
  let orgSlug = '';
  let legalEntityId = '';
  let otherEntityId = '';
  let deptId = '';
  const users: Record<string, string> = {};
  const sessions: Record<string, string> = {};
  const employees: Record<string, string> = {};

  const asUser = (who: string) => ({
    type: 'user' as const,
    userId: users[who]!,
    sessionId: sessions[who]!,
    aal: 'aal1' as const,
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function withApp<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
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
    await setRolePasswords(adminUrl, { ludy_app: 'hr37-app-pw', ludy_worker: 'hr37-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'hr37-app-pw');
    workerUrl = login('ludy_worker', 'hr37-worker-pw');

    const appPool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: workerUrl, max: 4 });
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    for (const key of ['owner', 'manager', 'staff', 'viewer', 'otherLe']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'hr37-notif-test',
        subject: randomUUID(),
        email: `${key}@hr37-notif.test`,
        name: `Test ${key}`,
      });
      sessions[key] = randomUUID();
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty HR37');
    orgId = created.orgId;
    orgSlug = created.slug;

    await withAdmin(async (c) => {
      const leRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      );
      legalEntityId = leRes.rows[0]!.id;

      const le2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh 2', 'branch', $2) RETURNING id`,
        [orgId, users.owner],
      );
      otherEntityId = le2.rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
        [orgId, users.manager, users.staff, users.viewer, users.otherLe],
      );

      // Restrict otherLe to otherEntityId only.
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, users.otherLe, otherEntityId, users.owner],
      );

      const deptRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_hr.department (org_id, legal_entity_id, name, manager_user_id)
         VALUES ($1, $2, 'Ky thuat', $3) RETURNING id`,
        [orgId, legalEntityId, users.manager],
      );
      deptId = deptRes.rows[0]!.id;

      for (const [who, leId, dId] of [
        ['manager', legalEntityId, deptId],
        ['staff', legalEntityId, deptId],
        ['viewer', legalEntityId, deptId],
        ['otherLe', otherEntityId, null],
      ] as const) {
        const empRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_hr.payroll_employee
             (org_id, legal_entity_id, department_id, user_id, display_name, status)
           VALUES ($1, $2, $3, $4, $5, 'active')
           RETURNING id`,
          [orgId, leId, dId, users[who], `Employee ${who}`],
        );
        employees[who] = empRes.rows[0]!.id;
      }
    });

    // Register Web Push + Mobile Native Push devices for owner, manager, staff, viewer.
    for (const who of ['owner', 'manager', 'staff', 'viewer']) {
      await runtime.execute(
        'kernel.push.subscribe',
        { endpoint: `https://push.example.com/hr37/${who}`, ...browserKeys(), label: `${who} browser` },
        { actor: asUser(who), orgId },
      );
      await runtime.execute(
        'kernel.native_push.register',
        { platform: 'apns', token: `apns-token-hr37-${who}-${randomUUID().slice(0, 8)}`, label: `${who} phone` },
        { actor: asUser(who), orgId },
      );
    }
  }, 180_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('registers all 5 HR notifying events in worker NOTIFY_COMMANDS and enforces worker-only SQL ACLs', async () => {
    for (const ev of [
      HR_APPROVAL_WAITING_EVENT,
      HR_ATTENDANCE_REMINDER_EVENT,
      HR_TIMESHEET_PUBLISHED_EVENT,
      HR_SHIFT_PUBLISHED_EVENT,
      HR_PAYSLIP_PUBLISHED_EVENT,
    ]) {
      expect(NOTIFY_COMMANDS.get(ev)).toEqual({ module: 'hr', command: 'hr.notification.dispatch' });
    }

    await expect(
      withApp((c) => c.query('SELECT * FROM ludy_hr.notification_reminders_due_orgs(10, NULL)')),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withApp((c) => c.query(`SELECT ludy_hr.notification_reminders_snapshot('2026-10-15'::date)`)),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withApp((c) => c.query(`SELECT * FROM ludy_hr.notification_approval_recipients('leave', $1::uuid)`, [randomUUID()])),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withApp((c) => c.query(`SELECT * FROM ludy_hr.notification_publish_recipients('payslip_published', $1::uuid)`, [randomUUID()])),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('dispatches content-free hr.approval_waiting to L1 manager and owner, excludes requester/viewer, and delivers Web + Mobile Push', async () => {
    const submitted = await runtime.execute<{ requestId: string }>(
      'hr.self.leave.request_submit',
      {
        kind: 'annual_leave',
        startOn: '2026-10-20',
        endOn: '2026-10-20',
        days: '1',
        reason: 'Confidential medical canary reason 999000 VND',
      },
      { actor: asUser('staff'), orgId },
    );

    const { rows: evRows } = await withAdmin((c) =>
      c.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = $2 AND payload ->> 'requestId' = $3
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, HR_APPROVAL_WAITING_EVENT, submitted.requestId],
      ),
    );
    expect(evRows).toHaveLength(1);
    const eventId = evRows[0]!.id;
    expect(JSON.stringify(evRows[0]!.payload)).not.toContain('Confidential');
    expect(JSON.stringify(evRows[0]!.payload)).not.toContain('999000');

    const first = await worker.execute<{ sent: number }>('hr.notification.dispatch', { eventId }, { actor: SYSTEM, orgId });
    expect(first.sent).toBe(2); // owner + L1 manager (excludes requester staff, viewer, and otherLe)

    // Replay is deduplicated cleanly.
    const replay = await worker.execute<{ sent: number }>('hr.notification.dispatch', { eventId }, { actor: SYSTEM, orgId });
    expect(replay.sent).toBe(0);

    const { rows: notifRows } = await withAdmin((c) =>
      c.query<{ id: string; user_id: string; kind: string; detail: Record<string, unknown> }>(
        `SELECT id, user_id, kind, detail FROM ludy_kernel.notification
         WHERE org_id = $1 AND event_id = $2 ORDER BY user_id`,
        [orgId, eventId],
      ),
    );
    expect(notifRows.map((r) => r.user_id).sort()).toEqual([users.owner, users.manager].sort());
    for (const row of notifRows) {
      expect(row.kind).toBe(HR_APPROVAL_WAITING_KIND);
      expect(row.detail).toEqual({});
    }

    // Web Push pending + targets.
    const pendingIds = await worker.query<string[]>('kernel.push.pending', { eventId }, { actor: SYSTEM, orgId });
    expect(pendingIds).toHaveLength(2);
    const webTarget = await worker.query<PushTargets | null>(
      'kernel.push.targets',
      { notificationId: pendingIds[0]! },
      { actor: SYSTEM, orgId },
    );
    expect(webTarget).toMatchObject({
      line: PUSH_KINDS.get(HR_APPROVAL_WAITING_KIND)?.line,
      path: `/${orgSlug}/hr/attendance?tab=approvals`,
    });

    // Mobile Native Push claim + delivery.
    const queuedJobs: Array<{ orgId: string; notificationId: string }> = [];
    const claimedCount = await enqueueNativePushes(
      {
        send: async (_name, data) => {
          queuedJobs.push(data as { orgId: string; notificationId: string });
          return 'job-ok';
        },
      },
      workerDb,
      50,
      orgId,
    );
    expect(claimedCount).toBe(2);

    const sentPayloads: NativePushPayload[] = [];
    const sender: NativePushSender = {
      id: 'hr37-test-sender',
      send: async (_target, payload) => {
        sentPayloads.push(payload);
        return 'sent';
      },
    };
    for (const job of queuedJobs) {
      const res = await runNativePushJob({ runtime: worker, sender, orgId: job.orgId, notificationId: job.notificationId });
      expect(res.sent).toBe(1);
    }
    expect(sentPayloads).toHaveLength(2);
    for (const payload of sentPayloads) {
      expect(payload.kind).toBe(HR_APPROVAL_WAITING_KIND);
      expect(payload.path).toBe(`/${orgSlug}/hr/attendance?tab=approvals`);
      expect(JSON.stringify(payload)).not.toContain('Confidential');
    }
  });

  it('dispatches content-free hr.timesheet_published and hr.shift_published notifications to active non-viewer employees only', async () => {
    const publishedTs = await runtime.execute<{ period: { id: string } }>(
      'hr.timesheet_period.publish',
      { legalEntityId, month: '2026-10', notifyEmployees: true },
      { actor: asUser('owner'), orgId },
    );
    const { rows: tsEvRows } = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = $2 AND payload ->> 'periodId' = $3
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, HR_TIMESHEET_PUBLISHED_EVENT, publishedTs.period.id],
      ),
    );
    expect(tsEvRows).toHaveLength(1);

    const tsDispatched = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: tsEvRows[0]!.id },
      { actor: SYSTEM, orgId },
    );
    expect(tsDispatched.sent).toBe(2); // manager + staff (viewer excluded, otherLe on different LE)

    const { rows: tsNotifs } = await withAdmin((c) =>
      c.query<{ kind: string; subject_id: string | null; user_id: string; detail: Record<string, unknown> }>(
        `SELECT kind, subject_id, user_id, detail FROM ludy_kernel.notification
         WHERE org_id = $1 AND event_id = $2`,
        [orgId, tsEvRows[0]!.id],
      ),
    );
    expect(tsNotifs.map((r) => r.user_id).sort()).toEqual([users.manager, users.staff].sort());
    for (const n of tsNotifs) {
      expect(n.kind).toBe(HR_TIMESHEET_PUBLISHED_KIND);
      expect(n.subject_id).toBe(publishedTs.period.id);
      expect(n.detail).toEqual({});
    }

    // Create a shift template + draft assignment for staff and publish roster without notifyChat.
    const tpl = await runtime.execute<{ id: string }>(
      'hr.shift.template.create',
      { legalEntityId, code: 'SANG', name: 'Ca sang', startMinute: 480, endMinute: 1020 },
      { actor: asUser('owner'), orgId },
    );
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_hr.shift_assignment
           (org_id, legal_entity_id, employee_id, department_id, shift_template_id, work_date, publish_status)
         VALUES ($1, $2, $3, $4, $5, '2026-10-19', 'draft')`,
        [orgId, legalEntityId, employees.staff, deptId, tpl.id],
      ),
    );
    await runtime.execute(
      'hr.shift.roster.publish',
      { legalEntityId, weekStart: '2026-10-19', notifyChat: false },
      { actor: asUser('owner'), orgId },
    );
    const { rows: shiftEvRows } = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = $2 AND payload ->> 'weekStart' = '2026-10-19'
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, HR_SHIFT_PUBLISHED_EVENT],
      ),
    );
    expect(shiftEvRows).toHaveLength(1);

    const shiftDispatched = await worker.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: shiftEvRows[0]!.id },
      { actor: SYSTEM, orgId },
    );
    expect(shiftDispatched.sent).toBe(1); // staff only

    const { rows: shiftNotifs } = await withAdmin((c) =>
      c.query<{ kind: string; user_id: string; detail: Record<string, unknown> }>(
        `SELECT kind, user_id, detail FROM ludy_kernel.notification
         WHERE org_id = $1 AND event_id = $2`,
        [orgId, shiftEvRows[0]!.id],
      ),
    );
    expect(shiftNotifs).toEqual([{ kind: HR_SHIFT_PUBLISHED_KIND, user_id: users.staff, detail: {} }]);
  });

  it('runs hr.notification.reminders_sweep without any chat broker, respects VN quiet hours, dedupes per day, and honors mute', async () => {
    // 22:30 VN time (15:30 UTC) -> quiet hours, must skip completely.
    const quiet = await runHrNotificationRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-10-15T15:30:00Z'),
    });
    expect(quiet.skippedQuietHours).toBe(true);
    expect(quiet.notified).toBe(0);

    // Mute hr.attendance_reminder for manager so only staff + otherLe get reminded.
    await runtime.execute(
      'kernel.notification.mute',
      { kind: HR_ATTENDANCE_REMINDER_KIND, muted: true },
      { actor: asUser('manager'), orgId },
    );

    // 09:30 VN time on Thursday 2026-10-15 (02:30 UTC) -> workday, after 09:00 check-in threshold.
    const notifiedOrgs: string[] = [];
    const pass1 = await runHrNotificationRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-10-15T02:30:00Z'),
      onNotifiedOrg: (id) => notifiedOrgs.push(id),
    });
    expect(pass1.skippedQuietHours).toBe(false);
    expect(pass1.orgs).toBeGreaterThanOrEqual(1);
    expect(pass1.notified).toBe(2); // staff + otherLe (manager muted, viewer excluded)
    expect(notifiedOrgs).toContain(orgId);

    // Second sweep same day is deduplicated cleanly.
    const pass2 = await runHrNotificationRemindersSweep({
      runtime: worker,
      workerDb,
      now: new Date('2026-10-15T03:00:00Z'),
    });
    expect(pass2.notified).toBe(0);
    expect(pass2.deduplicated).toBeGreaterThanOrEqual(2);

    // Unmute manager for subsequent tests.
    await runtime.execute(
      'kernel.notification.mute',
      { kind: HR_ATTENDANCE_REMINDER_KIND, muted: false },
      { actor: asUser('manager'), orgId },
    );
  });

  it('suppresses hr.* Web Push and Mobile Native Push whenever hr is in tenant.apps_off', async () => {
    const fakeRunId = randomUUID();
    const { rows } = await withAdmin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.notification (org_id, user_id, kind, dedupe_key, subject_type, subject_id, legal_entity_id, detail)
         VALUES ($1, $2, $3, $4, 'hr.payroll_run', $5, $6, '{}'::jsonb)
         RETURNING id`,
        [orgId, users.staff, HR_PAYSLIP_PUBLISHED_KIND, `test_payslip_apps_off:${fakeRunId}`, fakeRunId, legalEntityId],
      ),
    );
    const notifId = rows[0]!.id;

    // Switch HR app off for this org (bump apps_version so Runtime cache refreshes too).
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
        [orgId],
      ),
    );

    // Both native_push_claim, native_push_targets, and kernel.push.targets must suppress it.
    const claimedWhileOff = await enqueueNativePushes(
      { send: async () => 'unexpected' },
      workerDb,
      50,
      orgId,
    );
    expect(claimedWhileOff).toBe(0);

    const nativeTargetsOff = await worker.query('kernel.native_push.targets', { notificationId: notifId }, { actor: SYSTEM, orgId });
    expect(nativeTargetsOff).toBeNull();

    const webTargetsOff = await worker.query('kernel.push.targets', { notificationId: notifId }, { actor: SYSTEM, orgId });
    expect(webTargetsOff).toBeNull();

    // Re-enable HR app -> now both Web Push and Native Mobile Push targets resolve cleanly!
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
        [orgId],
      ),
    );

    const webTargetsOn = await worker.query<PushTargets | null>('kernel.push.targets', { notificationId: notifId }, { actor: SYSTEM, orgId });
    expect(webTargetsOn).toMatchObject({
      line: PUSH_KINDS.get(HR_PAYSLIP_PUBLISHED_KIND)?.line,
      path: `/${orgSlug}/hr/my?tab=payslips&runId=${fakeRunId}`,
    });

    const sentPayloads: NativePushPayload[] = [];
    const delivered = await runNativePushJob({
      runtime: worker,
      sender: {
        id: 'hr37-test-sender',
        send: async (_t, payload) => {
          sentPayloads.push(payload);
          return 'sent';
        },
      },
      orgId,
      notificationId: notifId,
    });
    expect(delivered.sent).toBe(1);
    expect(sentPayloads[0]).toEqual({
      kind: HR_PAYSLIP_PUBLISHED_KIND,
      title: 'Phiếu lương mới đã sẵn sàng',
      orgSlug,
      subjectId: fakeRunId,
      path: `/${orgSlug}/hr/my?tab=payslips&runId=${fakeRunId}`,
    });
  });
});
