// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Vy Routines Slice 1 Step 1 (#13418, Refs #13366):
//   - Routine CRUD lifecycle (create, update, pause, enable, archive, run_now, schedule validation)
//   - Member role/permission halt hooks (change_role -> viewer, permission.set vy.use=false, member.remove)
//   - Sweep worker Mode A: metered AI synthesis, AI-off deterministic fallback, AiBudgetExhaustedError fallback,
//     review_task creation, and unhired_policy handling
//   - Sweep worker Mode B: vy.routine_due zero-PII wake dispatch, MCP step/proposal commands, and CAS timeout fallback
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type VyRoutineWriter } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  VY_ROUTINE_BUSY_BACKOFF_MS,
  VY_ROUTINE_BUSY_MAX_WINDOW_MS,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import {
  VY_ROUTINE_STARTERS,
  validateRoutineSchedule,
  type VyActivityDetailResult,
  type VyRoutineRunDetailView,
  type VyRoutineRunView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import type { WakeJob } from '../src/mcp-wake.ts';
import { sweepVyRoutines } from '../src/vy-routines-worker.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Vy Routines Slice 1 end-to-end CRUD, halt hooks, Mode A, and Mode B worker (#13418)', () => {
  const dbName = `ludy_test_vy_routines_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appRt: Runtime;
  let workerRt: Runtime;
  let workerDb: ReturnType<typeof createDb>;

  let orgId = '';
  let ownerId = '';
  let memberId = '';
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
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

    dbIds = await admin((c) => resolveDbIdentifiers(c));
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const mkUrl = (role: 'ludy_app' | 'ludy_worker', pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = pw;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: mkUrl('ludy_app', 'test-app-pw'), max: 6 }, dbIds);
    const workerPool = createDbPool({ connectionString: mkUrl('ludy_worker', 'test-worker-pw'), max: 6 }, dbIds);
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    ownerId = await upsertIdentity(appDb, { issuer: 'vy-rt-e2e', subject: randomUUID(), email: 'owner@vy-e2e.test', name: 'Owner' });
    memberId = await upsertIdentity(appDb, { issuer: 'vy-rt-e2e', subject: randomUUID(), email: 'member@vy-e2e.test', name: 'Member' });
    orgId = (await createOrg(appRt, asUser(ownerId), 'Vy Routines E2E Org')).orgId;

    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, memberId]),
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('supports full routine CRUD lifecycle and rejects sub-hourly cron schedules', async () => {
    // Reject sub-hourly cron (*/15 * * * *) with VALIDATION (422).
    await expect(
      appRt.execute(
        'kernel.vy.routine.create',
        {
          name: 'Too frequent',
          instruction: 'Every 15 minutes',
          scheduleKind: 'custom_cron',
          scheduleCron: '*/15 * * * *',
        },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });

    const created = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Điểm tin sáng',
        description: 'Tổng hợp công việc và phê duyệt đầu ngày',
        instruction: 'Tóm tắt công việc ưu tiên và đề xuất đang chờ duyệt',
        starterKind: 'morning_executive_brief',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
        timezone: 'Asia/Ho_Chi_Minh',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(created.status).toBe('active');
    expect(created.nextRunAt).not.toBeNull();

    const updated = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.update',
      {
        routineId: created.id,
        name: 'Điểm tin sáng cập nhật',
        scheduleKind: 'weekdays',
        scheduleCron: '30 8 * * 1-5',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(updated.name).toBe('Điểm tin sáng cập nhật');
    expect(updated.scheduleKind).toBe('weekdays');

    const paused = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.pause',
      { routineId: created.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(paused.status).toBe('paused');
    expect(paused.nextRunAt).toBeNull();

    const resumed = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.enable',
      { routineId: created.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(resumed.status).toBe('active');
    expect(resumed.nextRunAt).not.toBeNull();

    const list = await appRt.query<VyRoutineView[]>(
      'kernel.vy.routine.list',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(list.some((r) => r.id === created.id)).toBe(true);

    const archived = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.archive',
      { routineId: created.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(archived.status).toBe('archived');
    expect(archived.nextRunAt).toBeNull();
  });

  it('halts member-owned routines when vy.use is revoked or member is downgraded to viewer', async () => {
    const r1 = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Member daily routine',
        instruction: 'Check my daily tasks',
        scheduleKind: 'daily',
        scheduleCron: '0 9 * * *',
      },
      { actor: asUser(memberId), orgId, idempotencyKey: randomUUID() },
    );

    // Revoking vy.use halts member's active routine with owner_lost_vy_use.
    await appRt.execute(
      'kernel.member.permission.set',
      { userId: memberId, permission: 'vy.use', allowed: false },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const afterRevoke = await appRt.query<VyRoutineView>(
      'kernel.vy.routine.get',
      { routineId: r1.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(afterRevoke.status).toBe('halted_permission');
    expect(afterRevoke.haltReason).toBe('owner_lost_vy_use');

    // Restore vy.use, re-enable routine, then downgrade member to viewer -> owner_role_downgraded.
    await appRt.execute(
      'kernel.member.permission.set',
      { userId: memberId, permission: 'vy.use', allowed: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await appRt.execute(
      'kernel.vy.routine.enable',
      { routineId: r1.id },
      { actor: asUser(memberId), orgId, idempotencyKey: randomUUID() },
    );
    await appRt.execute(
      'kernel.member.change_role',
      { userId: memberId, role: 'viewer' },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const afterDowngrade = await appRt.query<VyRoutineView>(
      'kernel.vy.routine.get',
      { routineId: r1.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(afterDowngrade.status).toBe('halted_permission');
    expect(afterDowngrade.haltReason).toBe('owner_role_downgraded');
  });

  it('executes Mode A with metered AI, AI-off fallback, budget-exhausted fallback, and review_task creation', async () => {
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Bản tin điều hành Mode A',
        instruction: 'Tóm tắt tình hình hôm nay và tạo việc rà soát',
        starterKind: 'morning_executive_brief',
        scheduleKind: 'manual',
        coworkerPlan: [
          { stepKey: 'today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'review_task' },
        ],
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Metered AI writer succeeds -> open_core_metered_ai, tainted=true, linkedTaskId created.
    const meteredWriter: VyRoutineWriter = {
      synthesize: async () => ({
        summary: 'Tóm tắt sáng: hệ thống hoạt động ổn định, không có khoản quá hạn khẩn cấp.',
        tainted: true,
        mode: 'open_core_metered_ai',
        tokensUsed: 240,
        costMicrousd: '1500',
      }),
    };
    const run1 = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: false },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const sweep1 = await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: meteredWriter,
    });
    expect(sweep1.executedModeA).toBeGreaterThanOrEqual(1);

    const detail1 = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: run1.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(detail1.run.status).toBe('completed');
    expect(detail1.run.executionMode).toBe('open_core_metered_ai');
    expect(detail1.run.tainted).toBe(true);
    expect(detail1.run.aiTokensUsed).toBe(240);
    expect(detail1.run.aiCostMicrousd).toBe('1500');
    expect(detail1.run.linkedTaskId).not.toBeNull();
    expect(detail1.proposals).toEqual([]);

    const activityDetail1 = await appRt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'routine_run', subjectId: run1.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(activityDetail1.steps.length).toBeGreaterThanOrEqual(2);

    // 2. AI off (writer: null) -> deterministic fallback with real counts (1 open task from run1), tainted=false, 0 tokens.
    const run2 = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: null,
    });
    const detail2 = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: run2.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(detail2.run.status).toBe('completed');
    expect(detail2.run.executionMode).toBe('open_core_deterministic');
    expect(detail2.run.tainted).toBe(false);
    expect(detail2.run.aiTokensUsed).toBe(0);
    expect(Number(detail2.run.deterministicCounts.open_tasks ?? 0)).toBeGreaterThanOrEqual(1);

    // 3. AiBudgetExhaustedError -> degrades cleanly to deterministic fallback without halting routine.
    const exhaustedWriter: VyRoutineWriter = {
      synthesize: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    };
    const run3 = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: exhaustedWriter,
    });
    const detail3 = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: run3.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(detail3.run.status).toBe('completed');
    expect(detail3.run.executionMode).toBe('open_core_deterministic');
    expect(detail3.run.tainted).toBe(false);
  });

  it('dispatches Mode B zero-PII vy.routine_due wake and falls back to Mode A after wake_deadline_at', async () => {
    const grantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Claw GM', 'claw.example.test', ARRAY['ludy.read', 'ludy.engage.write'], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, grantId, ownerId, `oauth-${grantId}`, `client-${grantId}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_grant_id, billing_entitled, billing_disabled)
         VALUES ($1, 'gm', 'active', $2, true, false)
         ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'active', external_grant_id = EXCLUDED.external_grant_id, billing_disabled = false`,
        [orgId, grantId],
      );
    });
    const secret = makeWakeSecret(vault, orgId, grantId);
    await appRt.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://claw.example.test/wake', credential: secret.credential },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Mode B Claw Routine',
        instruction: 'Delegate morning digest to Claw',
        starterKind: 'morning_executive_brief',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '2 minutes' WHERE id = $1`, [routine.id]));

    const wakes: WakeJob[] = [];
    const sweepModeB = await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: null,
      wakeEnabled: true,
      sendWake: async (job) => {
        wakes.push(job);
      },
    });
    expect(sweepModeB.dispatchedModeB).toBe(1);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.orgId).toBe(orgId);

    // Verify zero-PII vy.routine_due wake payload in DB.
    const deliveries = await admin((c) =>
      c.query<{ type: string; body: Record<string, unknown> }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND type = 'vy.routine_due'`,
        [orgId],
      ),
    );
    expect(deliveries.rows).toHaveLength(1);
    const bodyData = deliveries.rows[0]!.body.data as Record<string, unknown>;
    expect(Object.keys(bodyData).sort()).toEqual(['routine_id', 'run_id', 'scheduled_on', 'starter_kind']);
    expect(bodyData.routine_id).toBe(routine.id);
    expect(bodyData.starter_kind).toBe('morning_executive_brief');

    const runId = bodyData.run_id as string;

    // Simulate Mode B wake timeout -> sweep reclaims via CAS and finishes cleanly in Mode A!
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine_run SET wake_deadline_at = now() - interval '1 minute' WHERE id = $1`, [runId]),
    );
    const sweepFallback = await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: null,
      wakeEnabled: true,
      sendWake: async () => {},
    });
    expect(sweepFallback.fallbackFromMcp).toBe(1);
    expect(sweepFallback.executedModeA).toBeGreaterThanOrEqual(1);

    const afterFallback = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId },
      { actor: asUser(ownerId), orgId },
    );
    expect(afterFallback.run.executionOwner).toBe('worker');
    expect(afterFallback.run.executionMode).toBe('open_core_deterministic');
    expect(afterFallback.run.status).toBe('completed');
  });

  it('excludes private-project tasks from Mode A AI-off deterministic counts and shared review tasks', async () => {
    const privateProjectId = randomUUID();
    const privateTaskId = randomUUID();
    const orgTaskId = randomUUID();
    const duePast = new Date(Date.now() - 24 * 60 * 60_000).toISOString();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, visibility, owner_user_id, created_by)
         VALUES ($1, $2, 'Secret Private Project', 'private', $3, $3)`,
        [orgId, privateProjectId, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, status, due, kind, source, created_by_type)
         VALUES ($1, $2, 'Confidential private project task', 'todo', $4, 'general', 'human', 'system'),
                ($1, $3, 'Org-visible task', 'todo', $4, 'general', 'human', 'system')`,
        [orgId, privateTaskId, orgTaskId, duePast],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by)
         VALUES ($1, $2, $3, $4)`,
        [orgId, privateProjectId, privateTaskId, ownerId],
      );
    });

    // Baseline org-visible open tasks before creating the routine (exclude private-project task).
    const baseline = await admin((c) =>
      c.query<{ open_n: string; overdue_n: string }>(
        `SELECT
           count(*)::text AS open_n,
           count(*) FILTER (WHERE t.due IS NOT NULL AND t.due < now())::text AS overdue_n
         FROM ludy_kernel.task t
         WHERE t.org_id = $1
           AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
           AND NOT EXISTS (
             SELECT 1 FROM ludy_projects.project_task pt
             JOIN ludy_projects.project p ON p.org_id = pt.org_id AND p.id = pt.project_id
             WHERE pt.org_id = t.org_id AND pt.task_id = t.id AND p.visibility <> 'org'
           )`,
        [orgId],
      ),
    );
    const expectedOpen = Number(baseline.rows[0]?.open_n ?? 0);
    const expectedOverdue = Number(baseline.rows[0]?.overdue_n ?? 0);
    expect(expectedOpen).toBeGreaterThanOrEqual(1);
    expect(expectedOverdue).toBeGreaterThanOrEqual(1);

    // Run Mode A AI-off fallback for ownerId (who CAN see the private project in UI, yet routine output is org-visible).
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Private project exclusion check',
        instruction: 'Review org-visible blockers only',
        starterKind: 'weekly_teamwork_blockers',
        scheduleKind: 'manual',
        coworkerPlan: [
          {
            stepKey: 'projects_blockers',
            coworkerKey: 'gm',
            domainRead: 'projects_today',
            actionKind: 'review_task',
          },
        ],
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const queued = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const sweep = await sweepVyRoutines({
      runtime: workerRt,
      workerDb,
      writer: null,
      wakeEnabled: false,
    });
    expect(sweep.executedModeA).toBeGreaterThanOrEqual(1);

    const detail = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: queued.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(detail.run.status).toBe('completed');
    expect(detail.run.privateRead).toBe(false);
    expect(detail.run.deterministicCounts.projects_open_tasks).toBe(expectedOpen);
    expect(detail.run.deterministicCounts.projects_overdue_tasks).toBe(expectedOverdue);
    expect(detail.run.linkedTaskId).toBeTruthy();

    // Shared review task embeds only the org-visible count, never including the private-project task.
    const linkedTask = await admin((c) =>
      c.query<{ description: string | null }>(
        `SELECT description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, detail.run.linkedTaskId],
      ),
    );
    expect(linkedTask.rows[0]?.description).toContain(`${expectedOpen} việc đang mở`);
    expect(linkedTask.rows[0]?.description).not.toContain('Confidential private project task');
  });

  it('requeues a busy routine run with 60s backoff on VY_RUN_BUSY, frees the org running slot, and completes on the next sweep (#13529)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'vy.routines.test' };
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Busy requeue routine',
        instruction: 'Check daily numbers once Vy is free',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const run = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const blocker = await workerRt.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerId, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: SYSTEM, orgId },
    );
    let blockerClosed = false;
    try {
      const beforeMs = Date.now();
      const sweepBusy = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      const afterMs = Date.now();

      expect(sweepBusy.reclaimFound).toBeGreaterThanOrEqual(1);
      expect(sweepBusy.executedModeA).toBe(0);
      expect(sweepBusy.failures).toBe(0);
      expect(sweepBusy.skipped).toBeGreaterThanOrEqual(1);

      const afterBusy = await appRt.query<VyRoutineRunDetailView>(
        'kernel.vy.routine.run_detail',
        { runId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(afterBusy.run.status).toBe('queued');
      // Queued busy retry leaves errorCode null so the UI does not render a destructive error badge while waiting.
      expect(afterBusy.run.errorCode).toBeNull();
      // Unused execution attempt is refunded on busy deferral so crash retries are preserved.
      expect(afterBusy.run.attemptCount).toBe(0);
      expect(afterBusy.run.finishedAt).toBeNull();
      expect(afterBusy.run.leaseExpiresAt).not.toBeNull();
      const retryMs = new Date(afterBusy.run.leaseExpiresAt!).getTime();
      expect(retryMs).toBeGreaterThanOrEqual(beforeMs + VY_ROUTINE_BUSY_BACKOFF_MS - 5_000);
      expect(retryMs).toBeLessThanOrEqual(afterMs + VY_ROUTINE_BUSY_BACKOFF_MS + 5_000);

      // Running concurrency slot is released immediately (0 running rows in org).
      const runningCount = await admin((c) =>
        c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND status = 'running'`, [orgId]),
      );
      expect(Number(runningCount.rows[0]?.n ?? -1)).toBe(0);

      // No duplicate started step is emitted when deferred before member Vy starts.
      const busyActivity = await appRt.query<VyActivityDetailResult>(
        'kernel.vy.activity.detail',
        { subjectType: 'routine_run', subjectId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(busyActivity.steps).toEqual([]);

      // During the 60s backoff window, sweep does not reclaim and direct reclaim_stale skips cleanly.
      const sweepDuringBackoff = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(sweepDuringBackoff.reclaimFound).toBe(0);

      const earlyReclaim = await workerRt.execute<{ action: string; reason?: string }>(
        'kernel.vy.routine.reclaim_stale',
        { runId: run.id },
        { actor: SYSTEM, orgId },
      );
      expect(earlyReclaim).toEqual({ action: 'skip', reason: 'backoff_not_elapsed' });

      // Release the blocking member_vy run and simulate the 60s backoff elapsing.
      await workerRt.execute(
        'kernel.member_vy.run.finish',
        { runId: blocker.runId, status: 'cancelled', errorCode: 'AGENT_RUN_NOT_LIVE' },
        { actor: SYSTEM, orgId },
      );
      blockerClosed = true;
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.vy_routine_run SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2`, [
          orgId,
          run.id,
        ]),
      );

      const sweepRetry = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(sweepRetry.reclaimFound).toBeGreaterThanOrEqual(1);
      expect(sweepRetry.executedModeA).toBeGreaterThanOrEqual(1);
      expect(sweepRetry.failures).toBe(0);

      const afterRetry = await appRt.query<VyRoutineRunDetailView>(
        'kernel.vy.routine.run_detail',
        { runId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(afterRetry.run.status).toBe('completed');
      expect(afterRetry.run.errorCode).toBeNull();
      expect(afterRetry.run.attemptCount).toBe(1);
      expect(afterRetry.run.finishedAt).not.toBeNull();
    } finally {
      if (!blockerClosed) {
        await workerRt
          .execute(
            'kernel.member_vy.run.finish',
            { runId: blocker.runId, status: 'cancelled', errorCode: 'AGENT_RUN_NOT_LIVE' },
            { actor: SYSTEM, orgId },
          )
          .catch(() => undefined);
      }
    }
  });

  it('survives more than five busy sweeps while an orphaned vy.routine_run expires and preserves crash-recovery retries (#13529)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'vy.routines.test' };
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Orphaned ai_run recovery routine',
        instruction: 'Wait out orphaned member_vy run expiry and keep crash retries intact',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const run = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const orphaned = await workerRt.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerId, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: SYSTEM, orgId },
    );
    let orphanedClosed = false;
    try {
      // 7 busy sweeps (> 5) must all requeue without failing or incrementing attempt_count.
      for (let sweepNo = 1; sweepNo <= 7; sweepNo += 1) {
        const res = await sweepVyRoutines({
          runtime: workerRt,
          workerDb,
          writer: null,
          wakeEnabled: false,
        });
        expect(res.failures).toBe(0);
        expect(res.skipped).toBeGreaterThanOrEqual(1);

        const detail = await appRt.query<VyRoutineRunDetailView>(
          'kernel.vy.routine.run_detail',
          { runId: run.id },
          { actor: asUser(ownerId), orgId },
        );
        expect(detail.run.status).toBe('queued');
        expect(detail.run.errorCode).toBeNull();
        expect(detail.run.attemptCount).toBe(0);
        expect(detail.run.finishedAt).toBeNull();

        await admin((c) =>
          c.query(`UPDATE ludy_kernel.vy_routine_run SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2`, [
            orgId,
            run.id,
          ]),
        );
      }

      // Now expire the orphaned member_vy ai_run (as happens at 30 minutes; move both started_at and expires_at
      // under session_replication_role = replica to satisfy CHECK (expires_at > started_at) and the start-time trigger)
      // and verify crash-recovery retries still work: lease attempt 1, simulate a worker crash (expired lease),
      // then reclaim as attempt 2 and complete cleanly.
      await admin((c) =>
        c.query(
          `BEGIN; SET LOCAL session_replication_role = replica; UPDATE ludy_kernel.ai_run SET started_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' WHERE org_id = '${orgId}' AND id = '${orphaned.runId}'; COMMIT;`,
        ),
      );
      orphanedClosed = true;

      const leasedAfterDeferrals = await workerRt.execute<{ action: string; routineRun?: VyRoutineRunView }>(
        'kernel.vy.routine.reclaim_stale',
        { runId: run.id },
        { actor: SYSTEM, orgId },
      );
      expect(leasedAfterDeferrals.action).toBe('execute_worker');
      expect(leasedAfterDeferrals.routineRun?.attemptCount).toBe(1);

      // Simulate worker crash on attempt 1 (lease expires without finishing).
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.vy_routine_run SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2`, [
          orgId,
          run.id,
        ]),
      );

      // Next sweep reclaims the crashed worker lease as attempt 2, closes the expired orphaned ai_run, and completes.
      const crashRecoverSweep = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(crashRecoverSweep.executedModeA).toBeGreaterThanOrEqual(1);
      expect(crashRecoverSweep.failures).toBe(0);

      const completed = await appRt.query<VyRoutineRunDetailView>(
        'kernel.vy.routine.run_detail',
        { runId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(completed.run.status).toBe('completed');
      expect(completed.run.errorCode).toBeNull();
      expect(completed.run.attemptCount).toBe(2);
      expect(completed.run.finishedAt).not.toBeNull();
    } finally {
      if (!orphanedClosed) {
        await workerRt
          .execute(
            'kernel.member_vy.run.finish',
            { runId: orphaned.runId, status: 'cancelled', errorCode: 'AGENT_RUN_NOT_LIVE' },
            { actor: SYSTEM, orgId },
          )
          .catch(() => undefined);
      }
    }
  });

  it('fails closed cleanly once VY_ROUTINE_BUSY_MAX_WINDOW_MS elapses without infinite requeue (#13529)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'vy.routines.test' };
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Bounded busy fail-closed routine',
        instruction: 'Fail closed if Vy stays busy past elapsed wait window',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const run = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const blocker = await workerRt.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerId, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: SYSTEM, orgId },
    );
    try {
      // First busy sweep requeues normally while within the 90-minute window.
      const firstSweep = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(firstSweep.failures).toBe(0);
      expect(firstSweep.skipped).toBeGreaterThanOrEqual(1);

      // Simulate the queued busy run having started beyond VY_ROUTINE_BUSY_MAX_WINDOW_MS (90m) and backoff elapsing.
      const pastWindowIso = new Date(Date.now() - VY_ROUTINE_BUSY_MAX_WINDOW_MS - 60_000).toISOString();
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.vy_routine_run
              SET started_at = $3::timestamptz,
                  lease_expires_at = now() - interval '1 second'
            WHERE org_id = $1 AND id = $2`,
          [orgId, run.id, pastWindowIso],
        ),
      );

      // Real sweep path leases one final attempt to check whether Vy freed up; since Vy is still busy,
      // defer_busy fails it closed cleanly without requeuing infinitely.
      const finalSweep = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(finalSweep.failures).toBeGreaterThanOrEqual(1);
      expect(finalSweep.executedModeA).toBe(0);

      const finalDetail = await appRt.query<VyRoutineRunDetailView>(
        'kernel.vy.routine.run_detail',
        { runId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(finalDetail.run.status).toBe('failed');
      expect(finalDetail.run.errorCode).toBe('VY_RUN_BUSY');
      expect(finalDetail.run.leaseExpiresAt).toBeNull();
      expect(finalDetail.run.finishedAt).not.toBeNull();

      const updatedRoutine = await appRt.query<VyRoutineView>(
        'kernel.vy.routine.get',
        { routineId: routine.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(updatedRoutine.lastRunStatus).toBe('failed');

      const failedActivity = await appRt.query<VyActivityDetailResult>(
        'kernel.vy.activity.detail',
        { subjectType: 'routine_run', subjectId: run.id },
        { actor: asUser(ownerId), orgId },
      );
      expect(failedActivity.steps.some((step) => step.kind === 'failed' && step.status === 'failed')).toBe(true);

      // Subsequent sweep never picks up the failed run again.
      const afterFinal = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: null,
        wakeEnabled: false,
      });
      expect(afterFinal.reclaimFound).toBe(0);
    } finally {
      await workerRt
        .execute(
          'kernel.member_vy.run.finish',
          { runId: blocker.runId, status: 'cancelled', errorCode: 'AGENT_RUN_NOT_LIVE' },
          { actor: SYSTEM, orgId },
        )
        .catch(() => undefined);
    }
  });

  it('Wave 37-2: returns no_data band for empty entities on finance_cash_risk and finance_month_close_status (#13752)', async () => {
    const emptyOrg = await createOrg(appRt, asUser(ownerId), `EmptyW37 ${randomUUID().slice(0, 6)}`);
    const emptyEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [emptyOrg.orgId],
          )
        ).rows[0]!.id,
    );

    const cashRisk = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk', legalEntityId: emptyEntity },
      { actor: asUser(ownerId), orgId: emptyOrg.orgId },
    );
    expect(cashRisk.recordsReadCount).toBe(0);
    expect(cashRisk.counts.cash_risk_has_data).toBe(false);
    expect(cashRisk.counts.cash_risk_band).toBe('no_data');
    expect(cashRisk.summary).toContain('no_data');

    const closeStatus = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_month_close_status', legalEntityId: emptyEntity },
      { actor: asUser(ownerId), orgId: emptyOrg.orgId },
    );
    expect(closeStatus.recordsReadCount).toBe(0);
    expect(closeStatus.counts.month_close_has_data).toBe(false);
    expect(closeStatus.counts.month_close_band).toBe('no_data');
    expect(closeStatus.summary).toContain('no_data');

    // Populate a journal entry with a negative VN 1121 balance (overdraft) so both reads execute the
    // non-empty SQL paths (including latestRevisionSql and unbookedBankLinePredicate) and never mask shortfalls.
    const entryId = randomUUID();
    const secretMemo = 'Confidential Counterparty Nguyen Van Secret 0999888777';
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 40, $3, 'finance.manual', $4, $5)`,
        [emptyOrg.orgId, entryId, secretMemo, randomUUID(), emptyEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 2000000::numeric, 0, $3),
                ($1, $2, 2, '1121', 0, 2000000::numeric, $3)`,
        [emptyOrg.orgId, entryId, emptyEntity],
      );
      await c.query('COMMIT');
    });

    const activeCashRisk = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk', legalEntityId: emptyEntity },
      { actor: asUser(ownerId), orgId: emptyOrg.orgId },
    );
    expect(activeCashRisk.counts.cash_risk_has_data).toBe(true);
    expect(activeCashRisk.counts.cash_risk_booked_cash_amount).toBe('-2000000');
    expect(activeCashRisk.counts.cash_risk_low_point_amount).toBe('-2000000');
    expect(activeCashRisk.counts.cash_risk_band).toBe('high_risk');
    expect(JSON.stringify(activeCashRisk)).not.toContain(secretMemo);

    const activeCloseStatus = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_month_close_status', legalEntityId: emptyEntity },
      { actor: asUser(ownerId), orgId: emptyOrg.orgId },
    );
    expect(activeCloseStatus.counts.month_close_has_data).toBe(true);
    expect(activeCloseStatus.counts.month_close_band).not.toBe('no_data');
    expect(JSON.stringify(activeCloseStatus)).not.toContain(secretMemo);

    // Second legal entity with a +10m surplus must NOT mask the first entity's -2m shortfall at org scope.
    const surplusEntity = randomUUID();
    const surplusEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
         VALUES ($1, $2, 'Surplus Entity', false, $3)`,
        [emptyOrg.orgId, surplusEntity, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 5, 'Surplus seed', 'finance.manual', $3, $4)`,
        [emptyOrg.orgId, surplusEntryId, randomUUID(), surplusEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1121', 10000000::numeric, 0, $3),
                ($1, $2, 2, '4111', 0, 10000000::numeric, $3)`,
        [emptyOrg.orgId, surplusEntryId, surplusEntity],
      );
      await c.query('COMMIT');
    });

    const orgWideCashRisk = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk' },
      { actor: asUser(ownerId), orgId: emptyOrg.orgId },
    );
    expect(orgWideCashRisk.counts.cash_risk_has_data).toBe(true);
    expect(orgWideCashRisk.counts.cash_risk_band).toBe('high_risk');
    expect(orgWideCashRisk.counts.cash_risk_low_point_amount).toBe('-2000000');

    // Prior-month negative 1111 cash balance with larger positive 1121 and NO 1111 postings this month
    // must still carry forward into negativeCashDays > 0 and flag high_risk.
    const carryOrg = await createOrg(appRt, asUser(ownerId), `CarryW37 ${randomUUID().slice(0, 6)}`);
    const carryEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [carryOrg.orgId],
          )
        ).rows[0]!.id,
    );
    const e1 = randomUUID();
    const e2 = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, (pg_catalog.date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '5 days')::date, 'Prior neg 1111', 'finance.manual', $3, $4)`,
        [carryOrg.orgId, e1, randomUUID(), carryEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 5000000::numeric, 0, $3),
                ($1, $2, 2, '1111', 0, 5000000::numeric, $3)`,
        [carryOrg.orgId, e1, carryEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, (pg_catalog.date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '3 days')::date, 'Larger pos 1121', 'finance.manual', $3, $4)`,
        [carryOrg.orgId, e2, randomUUID(), carryEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '1121', 10000000::numeric, 0, $3),
                ($1, $2, 2, '4111', 0, 10000000::numeric, $3)`,
        [carryOrg.orgId, e2, carryEntity],
      );
      await c.query('COMMIT');
    });

    const carryCashRisk = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk', legalEntityId: carryEntity },
      { actor: asUser(ownerId), orgId: carryOrg.orgId },
    );
    expect(carryCashRisk.counts.cash_risk_has_data).toBe(true);
    expect(Number(carryCashRisk.counts.cash_risk_negative_cash_days)).toBeGreaterThanOrEqual(1);
    expect(carryCashRisk.counts.cash_risk_band).toBe('high_risk');

    // Global (us_gaap) entity with credit balance on 1110 (allowance for doubtful accounts) must NOT
    // treat 1110 as negative cash on hand (1000/1010/1020 only).
    const globalOrg = await createOrg(appRt, asUser(ownerId), `GlobalW37 ${randomUUID().slice(0, 6)}`);
    const globalEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [globalOrg.orgId],
          )
        ).rows[0]!.id,
    );
    const gEntry = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '2020-01-01'::date)`,
        [globalOrg.orgId, globalEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2, 'Allowance 1110', 'finance.manual', $3, $4)`,
        [globalOrg.orgId, gEntry, randomUUID(), globalEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6200', 1000000::numeric, 0, $3),
                ($1, $2, 2, '1110', 0, 1000000::numeric, $3)`,
        [globalOrg.orgId, gEntry, globalEntity],
      );
      await c.query('COMMIT');
    });

    const globalCashRisk = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk', legalEntityId: globalEntity },
      { actor: asUser(ownerId), orgId: globalOrg.orgId },
    );
    expect(globalCashRisk.counts.cash_risk_has_data).toBe(true);
    expect(globalCashRisk.counts.cash_risk_negative_cash_days).toBe(0);
    expect(globalCashRisk.counts.cash_risk_booked_cash_amount).toBe('0');
    expect(globalCashRisk.counts.cash_risk_band).toBe('low_risk');
  });

  it('Wave 38-1: guards cross-admin run_now on private hr_operations_pulse routines with clean 403 (#13794)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'vy.routines.test' };
    const adminBId = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `admin-b-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Admin B',
    });
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, adminBId]),
    );

    const hrRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Nhịp vận hành nhân sự hàng tuần',
        description: 'Tổng hợp số đếm nhân sự ẩn danh',
        instruction: 'Chỉ trả về số đếm tổng hợp ẩn danh.',
        starterKind: 'custom',
        scheduleKind: 'weekly',
        scheduleCron: '0 8 * * 1',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
        ],
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // Cross-admin caller must receive a clean Vietnamese 403 DomainError (never raw Postgres 42501).
    let caught: unknown;
    try {
      await appRt.execute(
        'kernel.vy.routine.run_now',
        { routineId: hrRoutine.id, dryRun: true },
        { actor: asUser(adminBId), orgId, idempotencyKey: randomUUID() },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(String((caught as { message?: string })?.message ?? '')).toContain('Chỉ người phụ trách lịch chạy');
    expect(String((caught as { message?: string })?.message ?? '')).not.toContain('42501');

    // Routine owner succeeds and creates a private_read/member_private run.
    const ownRun = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: hrRoutine.id, dryRun: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(ownRun.privateRead).toBe(true);
    expect(ownRun.sourceScope).toBe('member_private');
    expect(ownRun.status).toBe('queued');

    // Scheduled claim_tick excludes Mode B for hr_operations_pulse routines even when modeBEligible is true.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
        orgId,
        hrRoutine.id,
      ]),
    );
    const claimed = await workerRt.execute<
      { claimed: true; routineRun: VyRoutineRunView } | { claimed: false; reason: string }
    >(
      'kernel.vy.routine.claim_tick',
      { routineId: hrRoutine.id, modeBEligible: true },
      { actor: SYSTEM, orgId },
    );
    expect(claimed.claimed).toBe(true);
    if (claimed.claimed) {
      expect(claimed.routineRun.executionMode).toBe('open_core_deterministic');
      expect(claimed.routineRun.executionOwner).toBe('worker');
      expect(claimed.routineRun.privateRead).toBe(true);
      expect(claimed.routineRun.sourceScope).toBe('member_private');
    }
  });

  it('Wave 42-1: activates weekly_cash_risk_check as custom (0 migrations) and runs read-only finance_cash_risk (#14044)', async () => {
    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_cash_risk_check');
    expect(starter).toBeDefined();
    expect(starter!.persistedStarterKind).toBe('custom');
    expect(starter!.scheduleKind).toBe('weekly');
    expect(starter!.scheduleCron).toBe('0 8 * * 2');
    expect(validateRoutineSchedule(starter!.scheduleKind, starter!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    const cashOrg = await createOrg(appRt, asUser(ownerId), `CashRiskW42 ${randomUUID().slice(0, 6)}`);
    const cashEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [cashOrg.orgId],
          )
        ).rows[0]!.id,
    );

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { actor: asUser(ownerId), orgId: cashOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect(routine.starterKind).toBe('custom');
    expect(routine.scheduleKind).toBe('weekly');
    expect(routine.scheduleCron).toBe('0 8 * * 2');
    expect(routine.coworkerPlan).toEqual([
      { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
    ]);

    const journalCountBefore = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`,
              [cashOrg.orgId],
            )
          ).rows[0]!.n,
        ),
    );
    const paymentCountBefore = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_finance.supplier_payment WHERE org_id = $1`,
              [cashOrg.orgId],
            )
          ).rows[0]!.n,
        ),
    );

    const read = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_cash_risk', legalEntityId: cashEntity },
      { actor: asUser(ownerId), orgId: cashOrg.orgId },
    );
    expect(read.counts.cash_risk_has_data).toBe(false);
    expect(read.counts.cash_risk_band).toBe('no_data');
    expect(read.counts.cash_risk_booked_cash_amount).toBe('0');
    expect(read.counts.cash_risk_approved_ap_amount).toBe('0');
    expect(read.counts.cash_risk_low_point_amount).toBe('0');

    // Read-only guarantee: zero journal entries or supplier payments created.
    const journalCountAfter = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`,
              [cashOrg.orgId],
            )
          ).rows[0]!.n,
        ),
    );
    const paymentCountAfter = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_finance.supplier_payment WHERE org_id = $1`,
              [cashOrg.orgId],
            )
          ).rows[0]!.n,
        ),
    );
    expect(journalCountAfter).toBe(journalCountBefore);
    expect(paymentCountAfter).toBe(paymentCountBefore);
  });

  it('Wave 50-4: activates morning_ops_executive_digest as custom (0 migrations), runs all 3 reads read-only with AI off, and enforces HR privacy and eSign exclusions (#14387)', async () => {
    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'morning_ops_executive_digest');
    expect(starter).toBeDefined();
    expect(starter!.persistedStarterKind).toBe('custom');
    expect(starter!.scheduleKind).toBe('weekdays');
    expect(starter!.scheduleCron).toBe('0 8 * * 1-5');
    expect(starter!.coworkerPlan).toEqual([
      { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(validateRoutineSchedule(starter!.scheduleKind, starter!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // Use a fresh owner so this test does not hit the 5/day org_create_per_day limit shared by ownerId across tests.
    const digestOwnerId = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `digest-owner-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Digest Owner',
    });
    const digestOrg = await createOrg(appRt, asUser(digestOwnerId), `MorningOpsW50 ${randomUUID().slice(0, 6)}`);
    const digestAdminB = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `digest-admin-b-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Digest Admin B',
    });
    const digestMember = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `digest-member-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Digest Member',
    });

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant
            SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['finance', 'hr', 'sign']::text[]))
          WHERE org_id = $1`,
        [digestOrg.orgId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [digestOrg.orgId, digestAdminB, digestMember],
      );

      // Finance overview signal: 1 failed file with hold_error in the last 7 days.
      const finSha = randomUUID().replaceAll('-', '').padEnd(64, 'f').slice(0, 64);
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, hold_error, created_by
         ) VALUES ($1, 'receipt-failed.pdf', 'application/pdf', 512, $2, $3, $4, 'upload', 'HOLD_RETRY_EXHAUSTED', $5)`,
        [digestOrg.orgId, `org/${digestOrg.orgId}/${finSha}`, `content:${finSha}`, finSha, digestOwnerId],
      );

      // HR pulse signal: 1 pending leave request so owner vs non-admin member privacy check is non-vacuous.
      const digestEntityId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
          [digestOrg.orgId],
        )
      ).rows[0]!.id;
      const hrEmployeeId = randomUUID();
      const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      await c.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, created_by
         ) VALUES ($1, $2, $3, 'SECRET-HR-EMPLOYEE', 'active', $4)`,
        [digestOrg.orgId, hrEmployeeId, digestEntityId, digestOwnerId],
      );
      await c.query(
        `INSERT INTO ludy_hr.leave_request (
           org_id, id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, reason
         ) VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, 'annual_leave', 1, 'pending_l1', 'SECRET-LEAVE-REASON')`,
        [digestOrg.orgId, randomUUID(), digestEntityId, hrEmployeeId, vnToday.slice(0, 7), vnToday],
      );

      // eSign confidentiality exclusions: seed 1 normal completed sealed standalone envelope (included)
      // plus 1 hr_contract and 1 private meeting_minutes (retained_org_visible = false, both excluded).
      const seedEnv = async (title: string, sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes') => {
        const sha = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
        const fileId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.file (
               org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
             ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
             RETURNING id`,
            [digestOrg.orgId, `${sourceKind}-${sha.slice(0, 6)}.pdf`, `org/${digestOrg.orgId}/${sha}`, `content:${sha}`, sha, digestOwnerId],
          )
        ).rows[0]!.id;
        const isMinutes = sourceKind === 'meeting_minutes';
        await c.query(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
             sealed_sha256, retained_org_visible, retained_reader_ids, completed_at, created_by
           ) VALUES ($1, $2, 'completed', 'sequential', $3, $4, $5, $6, $7, $8, 'passed', 'sealed', $9, $10, $11, now(), $12)`,
          [
            digestOrg.orgId,
            title,
            sourceKind,
            isMinutes ? randomUUID() : null,
            fileId,
            `org/${digestOrg.orgId}/${sha}`,
            `content:${sha}`,
            sha,
            randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64),
            isMinutes ? false : null,
            isMinutes ? [digestOwnerId] : null,
            digestOwnerId,
          ],
        );
      };

      await seedEnv('MSA Vendor Public', 'standalone');
      await seedEnv('SECRET-HR-CONTRACT', 'hr_contract');
      await seedEnv('SECRET-MEETING-MINUTES', 'meeting_minutes');
    });

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { actor: asUser(digestOwnerId), orgId: digestOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect(routine.starterKind).toBe('custom');
    expect(routine.coworkerPlan.every((s) => s.coworkerKey === 'gm' && s.actionKind === 'none')).toBe(true);

    // Cross-admin run_now is blocked with a clean Vietnamese 403 because coworkerPlan includes hr_operations_pulse.
    let crossErr: unknown;
    try {
      await appRt.execute(
        'kernel.vy.routine.run_now',
        { routineId: routine.id, dryRun: true },
        { actor: asUser(digestAdminB), orgId: digestOrg.orgId, idempotencyKey: randomUUID() },
      );
    } catch (error) {
      crossErr = error;
    }
    expect(crossErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-admin member evaluated through domain_read_system gets zeros + privateRead=true (owner/admin only).
    const memberHrRead = await workerRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; privateRead: boolean }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: digestMember, domainRead: 'hr_operations_pulse' },
      { actor: { type: 'system', component: 'vy.routines.test' }, orgId: digestOrg.orgId },
    );
    expect(memberHrRead.privateRead).toBe(true);
    expect(memberHrRead.recordsReadCount).toBe(0);
    expect(memberHrRead.counts.hr_pending_approvals).toBe(0);

    // eSign ops pulse counts only the 1 non-confidential standalone envelope (excludes hr_contract and private meeting_minutes).
    const signRead = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string; privateRead: boolean }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(digestOwnerId), orgId: digestOrg.orgId },
    );
    expect(signRead.privateRead).toBe(false);
    expect(signRead.counts.sign_pending_post_seal).toBe(1);
    expect(signRead.summary).not.toContain('SECRET-');

    // Run Mode A via sweepVyRoutines with AI off (writer: null); must complete deterministically with all 3 module counts,
    // mark privateRead=true, exclude Mode B, and create zero review tasks.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
        digestOrg.orgId,
        routine.id,
      ]),
    );

    // Register finance, hr, and sign on a dedicated worker runtime so effectiveModules() treats all 3 apps as installed
    // (mirroring production server startup) without altering earlier tests in this file.
    const digestWorkerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries, ...signQueries],
    });

    const sweepRes = await sweepVyRoutines({
      runtime: digestWorkerRt,
      workerDb,
      writer: null,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepRes.failures).toBe(0);

    const runs = await appRt.query<VyRoutineRunView[]>(
      'kernel.vy.routine.runs.list',
      { routineId: routine.id, limit: 5 },
      { actor: asUser(digestOwnerId), orgId: digestOrg.orgId },
    );
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.status).toBe('completed');
    expect(run.executionMode).toBe('open_core_deterministic');
    expect(run.executionOwner).toBe('worker');
    expect(run.sourceScope).toBe('member_private');
    expect(run.privateRead).toBe(true);
    expect(run.tainted).toBe(false);
    expect(run.linkedTaskId).toBeNull();
    expect(run.deterministicCounts.failed_files).toBe(1);
    expect(run.deterministicCounts.hr_pending_approvals).toBe(1);
    expect(run.deterministicCounts.sign_pending_post_seal).toBe(1);
    expect(run.summary).toContain('failed_files: 1');
    expect(run.summary).toContain('hr_pending_approvals: 1');
    expect(run.summary).toContain('sign_pending_post_seal: 1');
    expect(run.summary).not.toContain('SECRET-');

    // Also verify AI-on execution on real DB keeps privateRead=true, sourceScope=member_private, and creates zero review tasks.
    const aiRun = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: false },
      { actor: asUser(digestOwnerId), orgId: digestOrg.orgId, idempotencyKey: randomUUID() },
    );
    const meteredWriter: VyRoutineWriter = {
      synthesize: async (input) => {
        expect(input.deterministicCounts.failed_files).toBe(1);
        expect(input.deterministicCounts.hr_pending_approvals).toBe(1);
        expect(input.deterministicCounts.sign_pending_post_seal).toBe(1);
        return {
          summary: 'Tổng hợp sáng: 1 tệp lỗi, 1 duyệt nhân sự, 1 hồ sơ sau niêm phong.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 180,
          costMicrousd: '900',
        };
      },
    };
    const sweepAiRes = await sweepVyRoutines({
      runtime: digestWorkerRt,
      workerDb,
      writer: meteredWriter,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepAiRes.failures).toBe(0);

    const aiDetail = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: aiRun.id },
      { actor: asUser(digestOwnerId), orgId: digestOrg.orgId },
    );
    expect(aiDetail.run.status).toBe('completed');
    expect(aiDetail.run.executionMode).toBe('open_core_metered_ai');
    expect(aiDetail.run.executionOwner).toBe('worker');
    expect(aiDetail.run.sourceScope).toBe('member_private');
    expect(aiDetail.run.privateRead).toBe(true);
    expect(aiDetail.run.tainted).toBe(true);
    expect(aiDetail.run.linkedTaskId).toBeNull();
    expect(aiDetail.run.summary).not.toContain('SECRET-');

    const taskCount = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`,
              [digestOrg.orgId],
            )
          ).rows[0]!.n,
        ),
    );
    expect(taskCount).toBe(0);
  });

  it('Wave 55-4: activates monthly_ops_close_pulse as custom (0 migrations), runs all 3 reads read-only with AI off and AI on, and enforces HR privacy and eSign exclusions (#14503)', async () => {
    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'monthly_ops_close_pulse');
    expect(starter).toBeDefined();
    expect(starter!.persistedStarterKind).toBe('custom');
    expect(starter!.scheduleKind).toBe('monthly');
    expect(starter!.scheduleCron).toBe('0 8 1 * *');
    expect(starter!.coworkerPlan).toEqual([
      { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(validateRoutineSchedule(starter!.scheduleKind, starter!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // Use a fresh owner so this test does not hit the 5/day org_create_per_day limit shared by ownerId across tests.
    const closeOwnerId = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `close-pulse-owner-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Close Pulse Owner',
    });
    const closeOrg = await createOrg(appRt, asUser(closeOwnerId), `MonthlyOpsCloseW55 ${randomUUID().slice(0, 6)}`);
    const closeAdminB = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `close-pulse-admin-b-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Close Pulse Admin B',
    });
    const closeMember = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `close-pulse-member-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Close Pulse Member',
    });

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant
            SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['finance', 'hr', 'sign']::text[]))
          WHERE org_id = $1`,
        [closeOrg.orgId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [closeOrg.orgId, closeAdminB, closeMember],
      );

      const closeEntityId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
          [closeOrg.orgId],
        )
      ).rows[0]!.id;

      // Prior-month unbooked bank line so finance_month_close_status is non-vacuous (has_data=true, unbooked=1, open_items>=1).
      const prevMonthDate = (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '1 month')::date, 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d;
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description
         ) VALUES ($1, $2, '1121', $3, 1, $4::date, '-250000.0000', 'SECRET-BANK-LINE')`,
        [closeOrg.orgId, closeEntityId, randomUUID(), prevMonthDate],
      );

      // HR pulse signal: 1 pending leave request so owner vs non-admin member privacy check is non-vacuous.
      const hrEmployeeId = randomUUID();
      const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      await c.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, created_by
         ) VALUES ($1, $2, $3, 'SECRET-HR-EMPLOYEE', 'active', $4)`,
        [closeOrg.orgId, hrEmployeeId, closeEntityId, closeOwnerId],
      );
      await c.query(
        `INSERT INTO ludy_hr.leave_request (
           org_id, id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, reason
         ) VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, 'annual_leave', 1, 'pending_l1', 'SECRET-LEAVE-REASON')`,
        [closeOrg.orgId, randomUUID(), closeEntityId, hrEmployeeId, vnToday.slice(0, 7), vnToday],
      );

      // eSign confidentiality exclusions: seed 1 normal completed sealed standalone envelope (included)
      // plus 1 hr_contract and 1 private meeting_minutes (retained_org_visible = false, both excluded).
      const seedEnv = async (title: string, sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes') => {
        const sha = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
        const fileId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.file (
               org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
             ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
             RETURNING id`,
            [closeOrg.orgId, `${sourceKind}-${sha.slice(0, 6)}.pdf`, `org/${closeOrg.orgId}/${sha}`, `content:${sha}`, sha, closeOwnerId],
          )
        ).rows[0]!.id;
        const isMinutes = sourceKind === 'meeting_minutes';
        await c.query(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
             sealed_sha256, retained_org_visible, retained_reader_ids, completed_at, created_by
           ) VALUES ($1, $2, 'completed', 'sequential', $3, $4, $5, $6, $7, $8, 'passed', 'sealed', $9, $10, $11, now(), $12)`,
          [
            closeOrg.orgId,
            title,
            sourceKind,
            isMinutes ? randomUUID() : null,
            fileId,
            `org/${closeOrg.orgId}/${sha}`,
            `content:${sha}`,
            sha,
            randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64),
            isMinutes ? false : null,
            isMinutes ? [closeOwnerId] : null,
            closeOwnerId,
          ],
        );
      };

      await seedEnv('MSA Vendor Public Close', 'standalone');
      await seedEnv('SECRET-HR-CONTRACT', 'hr_contract');
      await seedEnv('SECRET-MEETING-MINUTES', 'meeting_minutes');
    });

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { actor: asUser(closeOwnerId), orgId: closeOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect(routine.starterKind).toBe('custom');
    expect(routine.scheduleKind).toBe('monthly');
    expect(routine.scheduleCron).toBe('0 8 1 * *');
    expect(routine.coworkerPlan.every((s) => s.coworkerKey === 'gm' && s.actionKind === 'none')).toBe(true);

    // Cross-admin run_now is blocked with a clean 403 because coworkerPlan includes hr_operations_pulse.
    let crossErr: unknown;
    try {
      await appRt.execute(
        'kernel.vy.routine.run_now',
        { routineId: routine.id, dryRun: true },
        { actor: asUser(closeAdminB), orgId: closeOrg.orgId, idempotencyKey: randomUUID() },
      );
    } catch (error) {
      crossErr = error;
    }
    expect(crossErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-admin member evaluated through domain_read_system gets zeros + privateRead=true.
    const memberHrRead = await workerRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; privateRead: boolean }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: closeMember, domainRead: 'hr_operations_pulse' },
      { actor: { type: 'system', component: 'vy.routines.test' }, orgId: closeOrg.orgId },
    );
    expect(memberHrRead.privateRead).toBe(true);
    expect(memberHrRead.recordsReadCount).toBe(0);
    expect(memberHrRead.counts.hr_pending_approvals).toBe(0);

    // eSign ops pulse counts only the 1 non-confidential standalone envelope.
    const signRead = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string; privateRead: boolean }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(closeOwnerId), orgId: closeOrg.orgId },
    );
    expect(signRead.privateRead).toBe(false);
    expect(signRead.counts.sign_pending_post_seal).toBe(1);
    expect(signRead.summary).not.toContain('SECRET-');

    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
        closeOrg.orgId,
        routine.id,
      ]),
    );

    const closeWorkerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries, ...signQueries],
    });

    // 1. Mode A sweep with AI off (writer: null).
    const sweepRes = await sweepVyRoutines({
      runtime: closeWorkerRt,
      workerDb,
      writer: null,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepRes.failures).toBe(0);

    const runs = await appRt.query<VyRoutineRunView[]>(
      'kernel.vy.routine.runs.list',
      { routineId: routine.id, limit: 5 },
      { actor: asUser(closeOwnerId), orgId: closeOrg.orgId },
    );
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.status).toBe('completed');
    expect(run.executionMode).toBe('open_core_deterministic');
    expect(run.executionOwner).toBe('worker');
    expect(run.sourceScope).toBe('member_private');
    expect(run.privateRead).toBe(true);
    expect(run.tainted).toBe(false);
    expect(run.linkedTaskId).toBeNull();
    expect(run.deterministicCounts.month_close_has_data).toBe(true);
    expect(run.deterministicCounts.month_close_unbooked_bank_lines).toBe(1);
    expect(run.deterministicCounts.hr_pending_approvals).toBe(1);
    expect(run.deterministicCounts.sign_pending_post_seal).toBe(1);
    expect(run.summary).toContain('month_close_unbooked_bank_lines: 1');
    expect(run.summary).toContain('hr_pending_approvals: 1');
    expect(run.summary).toContain('sign_pending_post_seal: 1');
    expect(run.summary).not.toContain('SECRET-');

    // 2. AI-on execution keeps privateRead=true, sourceScope=member_private, and zero side effects.
    const aiRun = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: false },
      { actor: asUser(closeOwnerId), orgId: closeOrg.orgId, idempotencyKey: randomUUID() },
    );
    const meteredWriter: VyRoutineWriter = {
      synthesize: async (input) => {
        expect(input.deterministicCounts.month_close_unbooked_bank_lines).toBe(1);
        expect(input.deterministicCounts.hr_pending_approvals).toBe(1);
        expect(input.deterministicCounts.sign_pending_post_seal).toBe(1);
        return {
          summary: 'Chốt sổ đầu tháng: 1 sao kê chưa hạch toán, 1 duyệt nhân sự, 1 hồ sơ sau niêm phong.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 190,
          costMicrousd: '950',
        };
      },
    };
    const sweepAiRes = await sweepVyRoutines({
      runtime: closeWorkerRt,
      workerDb,
      writer: meteredWriter,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepAiRes.failures).toBe(0);

    const aiDetail = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: aiRun.id },
      { actor: asUser(closeOwnerId), orgId: closeOrg.orgId },
    );
    expect(aiDetail.run.status).toBe('completed');
    expect(aiDetail.run.executionMode).toBe('open_core_metered_ai');
    expect(aiDetail.run.executionOwner).toBe('worker');
    expect(aiDetail.run.sourceScope).toBe('member_private');
    expect(aiDetail.run.privateRead).toBe(true);
    expect(aiDetail.run.tainted).toBe(true);
    expect(aiDetail.run.linkedTaskId).toBeNull();
    expect(aiDetail.run.summary).not.toContain('SECRET-');

    // Read-only guarantee: zero tasks, zero period locks, zero journal entries created.
    const counts = await admin(async (c) => {
      const tasks = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [closeOrg.orgId])).rows[0]!.n);
      const locks = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.period_lock WHERE org_id = $1`, [closeOrg.orgId])).rows[0]!.n);
      const journals = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`, [closeOrg.orgId])).rows[0]!.n);
      return { tasks, locks, journals };
    });
    expect(counts).toEqual({ tasks: 0, locks: 0, journals: 0 });
  });

  it('Wave 57-5: activates weekly_compliance_and_contracts_check as custom (0 migrations), runs all 3 reads read-only with AI off and AI on, and enforces HR privacy and eSign exclusions (#14532)', async () => {
    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_compliance_and_contracts_check');
    expect(starter).toBeDefined();
    expect(starter!.persistedStarterKind).toBe('custom');
    expect(starter!.scheduleKind).toBe('weekly');
    expect(starter!.scheduleCron).toBe('30 8 * * 1');
    expect(starter!.coworkerPlan).toEqual([
      { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ]);
    expect(validateRoutineSchedule(starter!.scheduleKind, starter!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    // Use a fresh owner so this test does not hit the 5/day org_create_per_day limit shared by ownerId across tests.
    const complianceOwnerId = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `compliance-owner-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Compliance Owner',
    });
    const complianceOrg = await createOrg(appRt, asUser(complianceOwnerId), `WeeklyComplianceW57 ${randomUUID().slice(0, 6)}`);
    const complianceAdminB = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `compliance-admin-b-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Compliance Admin B',
    });
    const complianceMember = await upsertIdentity(workerDb, {
      issuer: 'vy-rt-e2e',
      subject: randomUUID(),
      email: `compliance-member-${randomUUID().slice(0, 6)}@vy-e2e.test`,
      name: 'Compliance Member',
    });

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `UPDATE ludy_kernel.tenant
              SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['finance', 'hr', 'sign']::text[]))
            WHERE org_id = $1`,
          [complianceOrg.orgId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
           VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
          [complianceOrg.orgId, complianceAdminB, complianceMember],
        );

        const entityId = (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
            [complianceOrg.orgId],
          )
        ).rows[0]!.id;

        // Seed an approaching draft FCT assessment (invoice_date = todayVn - 7 => due on/after todayVn + 3)
        // with its required balanced purchase journal entry inside the same transaction
        // (deferred constraint trigger purchase_document_entry).
        const vnDates = (
          await c.query<{ today: string; invoice_date: string }>(
            `SELECT
               pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today,
               pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 7, 'YYYY-MM-DD') AS invoice_date`,
          )
        ).rows[0]!;
        const partyId = randomUUID();
        const fctDocId = randomUUID();
        const fctFileId = randomUUID();
        const purchaseEntryId = randomUUID();
        const fctSha = randomUUID().replaceAll('-', '').padEnd(64, 'f').slice(0, 64);
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, name, kind, tax_code)
           VALUES ($1, $2, 'SECRET-FOREIGN-VENDOR', 'organization', 'SECRET-TAX-999')`,
          [complianceOrg.orgId, partyId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.file (
             org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
           ) VALUES ($1, $2, $3, $4, 'fct.pdf', 'application/pdf', 512, 'upload', $5)`,
          [complianceOrg.orgId, fctFileId, fctSha, `org/${complianceOrg.orgId}/${fctSha}`, complianceOwnerId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, direction, party_id, invoice_number,
             invoice_date, currency, subtotal, vat_amount, total, source_file_id, created_by
           ) VALUES (
             $1, $2, $3, 'purchase', $4, 'SECRET-INV-999',
             $5::date, 'VND', 10000000, 0, 10000000, $6, $7
           )`,
          [complianceOrg.orgId, fctDocId, entityId, partyId, vnDates.invoice_date, fctFileId, complianceOwnerId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2, $3::date, 'SECRET-FOREIGN-SAAS', 'finance.purchase_document', $4, $5)`,
          [complianceOrg.orgId, purchaseEntryId, vnDates.invoice_date, fctDocId, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '6422', 10000000, 0, NULL, $3),
             ($1, $2, 2, '331', 0, 10000000, $4, $3)`,
          [complianceOrg.orgId, purchaseEntryId, entityId, partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.fct_assessment (
             org_id, id, legal_entity_id, period, purchase_document_id, party_id,
             contract_mode, service_category, currency, foreign_amount, exchange_rate,
             base_vnd, cit_rate, vat_rate, cit_taxable_vnd, cit_amount_vnd,
             vat_taxable_vnd, vat_amount_vnd, status, journal_entry_id, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             'net', 'services_saas', 'USD', 400, 25000,
             10000000, 0.05, 0.05, 10526316, 526316,
             11080333, 554017, 'draft', NULL, $7
           )`,
          [complianceOrg.orgId, randomUUID(), entityId, vnDates.invoice_date.slice(0, 7), fctDocId, partyId, complianceOwnerId],
        );

        // HR pulse signal: 1 pending leave request so owner vs non-admin member privacy check is non-vacuous.
        const hrEmployeeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_hr.payroll_employee (
             org_id, id, legal_entity_id, display_name, status, created_by
           ) VALUES ($1, $2, $3, 'SECRET-HR-EMPLOYEE', 'active', $4)`,
          [complianceOrg.orgId, hrEmployeeId, entityId, complianceOwnerId],
        );
        await c.query(
          `INSERT INTO ludy_hr.leave_request (
             org_id, id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, reason
           ) VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, 'annual_leave', 1, 'pending_l1', 'SECRET-LEAVE-REASON')`,
          [complianceOrg.orgId, randomUUID(), entityId, hrEmployeeId, vnDates.today.slice(0, 7), vnDates.today],
        );

        // eSign confidentiality exclusions: seed 1 normal completed sealed standalone envelope (included)
        // plus 1 hr_contract and 1 private meeting_minutes (retained_org_visible = false, both excluded).
        const seedEnv = async (title: string, sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes') => {
          const sha = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
          const fileId = (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.file (
                 org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
               ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
               RETURNING id`,
              [complianceOrg.orgId, `${sourceKind}-${sha.slice(0, 6)}.pdf`, `org/${complianceOrg.orgId}/${sha}`, `content:${sha}`, sha, complianceOwnerId],
            )
          ).rows[0]!.id;
          const isMinutes = sourceKind === 'meeting_minutes';
          await c.query(
            `INSERT INTO ludy_sign.envelope (
               org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
               source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
               sealed_sha256, retained_org_visible, retained_reader_ids, completed_at, created_by
             ) VALUES ($1, $2, 'completed', 'sequential', $3, $4, $5, $6, $7, $8, 'passed', 'sealed', $9, $10, $11, now(), $12)`,
            [
              complianceOrg.orgId,
              title,
              sourceKind,
              isMinutes ? randomUUID() : null,
              fileId,
              `org/${complianceOrg.orgId}/${sha}`,
              `content:${sha}`,
              sha,
              randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64),
              isMinutes ? false : null,
              isMinutes ? [complianceOwnerId] : null,
              complianceOwnerId,
            ],
          );
        };

        await seedEnv('MSA Vendor Public Compliance', 'standalone');
        await seedEnv('SECRET-HR-CONTRACT', 'hr_contract');
        await seedEnv('SECRET-MEETING-MINUTES', 'meeting_minutes');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { actor: asUser(complianceOwnerId), orgId: complianceOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect(routine.starterKind).toBe('custom');
    expect(routine.scheduleKind).toBe('weekly');
    expect(routine.scheduleCron).toBe('30 8 * * 1');
    expect(routine.coworkerPlan.every((s) => s.coworkerKey === 'gm' && s.actionKind === 'none')).toBe(true);

    // Cross-admin run_now is blocked with a clean 403 because coworkerPlan includes hr_operations_pulse.
    let crossErr: unknown;
    try {
      await appRt.execute(
        'kernel.vy.routine.run_now',
        { routineId: routine.id, dryRun: true },
        { actor: asUser(complianceAdminB), orgId: complianceOrg.orgId, idempotencyKey: randomUUID() },
      );
    } catch (error) {
      crossErr = error;
    }
    expect(crossErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-admin member evaluated through domain_read_system gets zeros + privateRead=true.
    const memberHrRead = await workerRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; privateRead: boolean }>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: complianceMember, domainRead: 'hr_operations_pulse' },
      { actor: { type: 'system', component: 'vy.routines.test' }, orgId: complianceOrg.orgId },
    );
    expect(memberHrRead.privateRead).toBe(true);
    expect(memberHrRead.recordsReadCount).toBe(0);
    expect(memberHrRead.counts.hr_pending_approvals).toBe(0);

    // eSign ops pulse counts only the 1 non-confidential standalone envelope.
    const signRead = await appRt.query<{ recordsReadCount: number; counts: Record<string, unknown>; summary: string; privateRead: boolean }>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(complianceOwnerId), orgId: complianceOrg.orgId },
    );
    expect(signRead.privateRead).toBe(false);
    expect(signRead.counts.sign_pending_post_seal).toBe(1);
    expect(signRead.summary).not.toContain('SECRET-');

    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
        complianceOrg.orgId,
        routine.id,
      ]),
    );

    const complianceWorkerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries, ...signQueries],
    });

    // 1. Mode A sweep with AI off (writer: null).
    const sweepRes = await sweepVyRoutines({
      runtime: complianceWorkerRt,
      workerDb,
      writer: null,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepRes.failures).toBe(0);

    const runs = await appRt.query<VyRoutineRunView[]>(
      'kernel.vy.routine.runs.list',
      { routineId: routine.id, limit: 5 },
      { actor: asUser(complianceOwnerId), orgId: complianceOrg.orgId },
    );
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.status).toBe('completed');
    expect(run.executionMode).toBe('open_core_deterministic');
    expect(run.executionOwner).toBe('worker');
    expect(run.sourceScope).toBe('member_private');
    expect(run.privateRead).toBe(true);
    expect(run.tainted).toBe(false);
    expect(run.linkedTaskId).toBeNull();
    expect(run.deterministicCounts.tax_calendar_has_data).toBe(true);
    expect(run.deterministicCounts.tax_fct_open_count).toBe(1);
    expect(run.deterministicCounts.tax_total_open_count).toBe(1);
    expect(run.deterministicCounts.tax_overdue_count).toBe(0);
    expect(run.deterministicCounts.tax_due_soon_14d_count).toBe(1);
    expect(run.deterministicCounts.tax_due_soon_30d_count).toBe(1);
    expect(run.deterministicCounts.hr_pending_approvals).toBe(1);
    expect(run.deterministicCounts.sign_pending_post_seal).toBe(1);
    expect(run.summary).toContain('tax_fct_open_count: 1');
    expect(run.summary).toContain('hr_pending_approvals: 1');
    expect(run.summary).toContain('sign_pending_post_seal: 1');
    expect(run.summary).not.toContain('SECRET-');

    // 2. AI-on execution keeps privateRead=true, sourceScope=member_private, and zero side effects.
    const aiRun = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: false },
      { actor: asUser(complianceOwnerId), orgId: complianceOrg.orgId, idempotencyKey: randomUUID() },
    );
    const meteredWriter: VyRoutineWriter = {
      synthesize: async (input) => {
        expect(input.deterministicCounts.tax_fct_open_count).toBe(1);
        expect(input.deterministicCounts.hr_pending_approvals).toBe(1);
        expect(input.deterministicCounts.sign_pending_post_seal).toBe(1);
        return {
          summary: 'Tuân thủ đầu tuần: 1 mục thuế nhà thầu đang mở, 1 duyệt nhân sự, 1 hồ sơ sau niêm phong.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 185,
          costMicrousd: '920',
        };
      },
    };
    const sweepAiRes = await sweepVyRoutines({
      runtime: complianceWorkerRt,
      workerDb,
      writer: meteredWriter,
      dueLimit: 100,
      reclaimLimit: 50,
    });
    expect(sweepAiRes.failures).toBe(0);

    const aiDetail = await appRt.query<VyRoutineRunDetailView>(
      'kernel.vy.routine.run_detail',
      { runId: aiRun.id },
      { actor: asUser(complianceOwnerId), orgId: complianceOrg.orgId },
    );
    expect(aiDetail.run.status).toBe('completed');
    expect(aiDetail.run.executionMode).toBe('open_core_metered_ai');
    expect(aiDetail.run.executionOwner).toBe('worker');
    expect(aiDetail.run.sourceScope).toBe('member_private');
    expect(aiDetail.run.privateRead).toBe(true);
    expect(aiDetail.run.tainted).toBe(true);
    expect(aiDetail.run.linkedTaskId).toBeNull();
    expect(aiDetail.run.summary).not.toContain('SECRET-');

    // Read-only guarantee: zero tasks, zero locked periods (journal_entry trigger inserts an unlocked placeholder row with locked_through NULL), zero new journal entries (only the 1 seeded purchase entry), and zero filing receipts created.
    const counts = await admin(async (c) => {
      const tasks = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [complianceOrg.orgId])).rows[0]!.n);
      const locks = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.period_lock WHERE org_id = $1 AND locked_through IS NOT NULL`, [complianceOrg.orgId])).rows[0]!.n);
      const journals = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`, [complianceOrg.orgId])).rows[0]!.n);
      const receipts = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.tax_filing_receipt WHERE org_id = $1`, [complianceOrg.orgId])).rows[0]!.n);
      return { tasks, locks, journals, receipts };
    });
    expect(counts).toEqual({ tasks: 0, locks: 0, journals: 1, receipts: 0 });
  });
});
