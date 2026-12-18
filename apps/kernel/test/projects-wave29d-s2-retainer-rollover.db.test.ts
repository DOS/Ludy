// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 2 (#9792, Refs #9790): PG17 DB integration tests for:
//   - Monthly and quarterly retainer cycle rollover math via projects.retainer.rollover_cycle
//   - Exact decimal.js carry-in & rollover cap calculation (excluding non-billable hours)
//   - Double-trigger idempotency & stale retainer_next_cycle_on advancement
//   - Archived-period non-resurrection (partial unique index + lookup across all statuses)
//   - Renewal-expiry stop (NEVER bill an expired retainer, manual or worker)
//   - Template task cloning (<= 20, same-project templates, labels, milestone link, spawnTasks=false)
//   - SQL definer permission boundary (ludy_worker ONLY; ludy_app refused 42501)
//   - Worker sweep cross-org & appOff isolation + manager auto-rollover notification
//   - End-to-end Wave 28A cash-loop handoff (billing_status starts 'none', manager updates to invoiced/collected).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectRetainerRolloverCycleResult,
  type ProjectBoard,
  type ProjectMilestonesListResult,
  type ProjectRetainerRolloverCycleResult,
  type ProjectRetainerStatusResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { sweepProjectsRetainerCycles } from '../src/projects-retainer-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 29D Slice 2: idempotent retainer rollover engine, worker sweep & Wave 28A handoff (#9792)', () => {
  const dbName = `ludy_test_retainer_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@retainer-s2.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    db = createDb(pool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    const reg = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('runs monthly/quarterly rollovers, carry-in/cap math, template cloning, idempotency, non-resurrection, renewal stop & Wave 28A handoff', async () => {
    const owner = await person('owner-s2');
    const member = await person('member-s2');
    const viewer = await person('viewer-s2');
    const org = await createOrg(rt, asUser(owner.userId), 'Retainer Rollover Agency');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'SEO Retainer Rollover',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '15000000',
      budgetHours: '40',
    });

    // 1) Create a label and 2 issue templates on the project
    const { label } = await exec<{ label: { id: string } }>(org.orgId, owner.userId, 'projects.label.create', {
      projectId,
      name: 'SEO Monthly',
      colorToken: 'label-blue',
    });
    const { template: tpl1 } = await exec<{ template: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.issue_template.create',
      {
        projectId,
        name: 'Audit từ khóa tháng',
        titlePrefix: '[SEO]',
        bodyTemplate: 'Kiểm tra từ khóa và traffic.',
        issueType: 'task',
        defaultPriority: 'high',
        defaultLabelIds: [label.id],
      },
    );
    const { template: tpl2 } = await exec<{ template: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.issue_template.create',
      {
        projectId,
        name: 'Báo cáo hiệu suất',
        issueType: 'improvement',
        defaultPriority: 'medium',
      },
    );

    // 2) Configure monthly retainer with 40h cap, 15,000,000 VND fee, carry_unused capped at 10h, renewalOn 2026-06-30
    await exec<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '15000000',
      feeCurrency: 'VND',
      rolloverMode: 'carry_unused',
      rolloverCapHours: '10.00',
      autoRollover: false,
      renewalOn: '2026-06-30',
      templateIds: [tpl1.id, tpl2.id],
    });

    // 3) Non-managers & unauthorized system component are refused
    await expect(
      exec(org.orgId, member.userId, 'projects.retainer.rollover_cycle', { projectId, targetDateOn: '2026-05-10' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      exec(org.orgId, viewer.userId, 'projects.retainer.rollover_cycle', { projectId, targetDateOn: '2026-05-10' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      workerRt.execute(
        'projects.retainer.rollover_cycle',
        { projectId },
        { actor: { type: 'system', component: 'worker:unauthorized' }, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 4) Rollover May 2026 (2026-05) -> creates billable Wave 28A milestone (billing_status = 'none') + 2 cloned tasks
    const mayRes = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId, targetDateOn: '2026-05-10' },
    );
    expect(() => zProjectRetainerRolloverCycleResult.parse(mayRes)).not.toThrow();
    expect(mayRes).toMatchObject({
      projectId,
      created: true,
      reason: 'created',
      periodKey: '2026-05',
      startOn: '2026-05-01',
      endOn: '2026-05-31',
      nextCycleOn: '2026-06-01',
      hoursCapSnapshot: '40.00',
      carryInHours: '0.00',
      billableAmount: '15000000.0000',
      billingCurrency: 'VND',
      tasksCreated: 2,
      notified: 0,
    });
    expect(mayRes.milestoneId).toBeTruthy();

    // Verify milestone starts strictly at billing_status = 'none' (NEVER auto-invoiced or auto-sent eSign)
    const msAfterMay = await query<ProjectMilestonesListResult>(org.orgId, owner.userId, 'projects.milestone.list', {
      projectId,
    });
    const mayMilestone = msAfterMay.milestones.find((m) => m.id === mayRes.milestoneId);
    expect(mayMilestone).toBeDefined();
    expect(mayMilestone?.billingStatus).toBe('none');
    expect(mayMilestone?.billableAmount).toBe('15000000.0000');
    expect(mayMilestone?.billingCurrency).toBe('VND');
    expect(mayMilestone?.billingDueOn).toBe('2026-05-31');
    expect(mayMilestone?.acceptanceEnvelopeId).toBeNull();
    expect(mayMilestone?.financeDraftId).toBeNull();
    expect(mayMilestone?.taskCount).toBe(2);

    // Verify cloned tasks carry template titles, descriptions, priorities, labels, and milestone link
    const board = await query<ProjectBoard>(org.orgId, owner.userId, 'projects.board', { projectId });
    const mayTasks = board.tasks.filter((t) => t.milestoneId === mayRes.milestoneId);
    expect(mayTasks).toHaveLength(2);
    const auditTask = mayTasks.find((t) => t.title.includes('[SEO] Audit từ khóa tháng (2026-05)'));
    expect(auditTask).toBeDefined();
    expect(auditTask?.priority).toBe('high');
    expect(auditTask?.labels?.map((l) => l.id)).toContain(label.id);

    // 5) Double-trigger idempotency on 2026-05 -> zero duplicate milestone or tasks
    const mayDup = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId, targetDateOn: '2026-05-20' },
    );
    expect(mayDup).toMatchObject({
      created: false,
      reason: 'already_exists',
      periodKey: '2026-05',
      milestoneId: mayRes.milestoneId,
      tasksCreated: 0,
    });

    // 6) Log 25h billable (1500m) + 5h non-billable (300m, excluded) in 2026-05 -> unused = 15h -> clamped to 10.00h cap!
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      taskId: auditTask!.id,
      startedAt: '2026-05-12T02:00:00Z',
      durationMinutes: 1500,
      billable: true,
    });
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      taskId: auditTask!.id,
      startedAt: '2026-05-14T02:00:00Z',
      durationMinutes: 300,
      billable: false,
    });

    // Rollover June 2026 (2026-06) with spawnTasks: false -> carryInHours = '10.00', tasksCreated = 0
    const junRes = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId, targetDateOn: '2026-06-05', spawnTasks: false },
    );
    expect(junRes).toMatchObject({
      created: true,
      reason: 'created',
      periodKey: '2026-06',
      startOn: '2026-06-01',
      endOn: '2026-06-30',
      nextCycleOn: '2026-07-01',
      hoursCapSnapshot: '40.00',
      carryInHours: '10.00',
      billableAmount: '15000000.0000',
      tasksCreated: 0,
    });

    // 7) Renewal-expiry stop: July 2026 starts 2026-07-01 > renewalOn 2026-06-30 -> NEVER bills expired retainer!
    const julExpired = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId, targetDateOn: '2026-07-01' },
    );
    expect(julExpired).toMatchObject({
      created: false,
      reason: 'renewal_expired',
      periodKey: '2026-07',
      milestoneId: null,
      tasksCreated: 0,
    });

    // 8) Archived-period non-resurrection: archive June 2026, set stale next_cycle_on = '2026-06-01', retry rollover
    await exec(org.orgId, owner.userId, 'projects.milestone.update', {
      projectId,
      milestoneId: junRes.milestoneId!,
      status: 'archived',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project SET retainer_next_cycle_on = '2026-06-01'::date WHERE org_id = $1 AND id = $2`,
        [org.orgId, projectId],
      );
    });
    const junArchivedRetry = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId, targetDateOn: '2026-06-15' },
    );
    expect(junArchivedRetry).toMatchObject({
      created: false,
      reason: 'already_exists',
      periodKey: '2026-06',
      milestoneId: junRes.milestoneId,
      nextCycleOn: '2026-07-01',
      tasksCreated: 0,
    });

    // 9) End-to-end Wave 28A cash-loop handoff on May 2026 cycle milestone (invoiced -> collected)
    await exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
      projectId,
      milestoneId: mayRes.milestoneId!,
      billingStatus: 'invoiced',
      invoiceRef: 'HD-RET-2026-05',
      billedAmount: '15000000',
      collectedAmount: '0',
    });
    await exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
      projectId,
      milestoneId: mayRes.milestoneId!,
      billingStatus: 'collected',
      invoiceRef: 'HD-RET-2026-05',
      billedAmount: '15000000',
      collectedAmount: '15000000',
    });
    const statusAfterPay = await query<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.status', {
      projectId,
    });
    const mayCycleView = statusAfterPay.cycles.find((c) => c.periodKey === '2026-05');
    expect(mayCycleView?.billingStatus).toBe('collected');
    expect(mayCycleView?.collectedAmount).toBe('15000000.0000');
    expect(mayCycleView?.invoiceRef).toBe('HD-RET-2026-05');

    // 10) Quarterly retainer math (Q2 -> Q3, rolloverMode = 'none' -> 0.00 carry-in)
    const { projectId: qProjectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Quarterly Advisory Retainer',
      billingMode: 'retainer',
      budgetCurrency: 'USD',
    });
    await exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: qProjectId,
      cadence: 'quarterly',
      hoursCap: '120.00',
      feeAmount: '3000',
      feeCurrency: 'USD',
      rolloverMode: 'none',
    });
    const q2Res = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: qProjectId, targetDateOn: '2026-05-15' },
    );
    expect(q2Res).toMatchObject({
      created: true,
      reason: 'created',
      periodKey: '2026-Q2',
      startOn: '2026-04-01',
      endOn: '2026-06-30',
      nextCycleOn: '2026-07-01',
      hoursCapSnapshot: '120.00',
      carryInHours: '0.00',
      billableAmount: '3000.0000',
      billingCurrency: 'USD',
    });
    const q3Res = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: qProjectId, targetDateOn: '2026-08-01' },
    );
    expect(q3Res).toMatchObject({
      created: true,
      reason: 'created',
      periodKey: '2026-Q3',
      startOn: '2026-07-01',
      endOn: '2026-09-30',
      nextCycleOn: '2026-10-01',
      carryInHours: '0.00',
    });

    // 11) Cadence switch overlap guard: switching from quarterly to monthly cannot double-bill 2026-07 inside 2026-Q3
    await exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: qProjectId,
      cadence: 'monthly',
    });
    const overlapRes = await exec<ProjectRetainerRolloverCycleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: qProjectId, targetDateOn: '2026-07-15' },
    );
    expect(overlapRes).toMatchObject({
      created: false,
      reason: 'overlaps_existing',
      periodKey: '2026-07',
      milestoneId: q3Res.milestoneId,
      tasksCreated: 0,
    });
  });

  it('enforces worker-only SQL definer privileges, cross-org/appOff isolation, renewal guard, and manager notifications', async () => {
    const ownerA = await person('owner-worker-a');
    const ownerB = await person('owner-worker-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Worker Retainer Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Worker Retainer Org B');

    // 1) ludy_app MUST NOT be able to call ludy_projects.retainer_cycles_due
    await expect(pool.query('SELECT * FROM ludy_projects.retainer_cycles_due(100)')).rejects.toMatchObject({
      code: '42501',
    });

    // 2) Org A: active opt-in retainer due today/past -> swept!
    const { projectId: dueProjectA } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Org A Auto Retainer',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
    });
    await exec(orgA.orgId, ownerA.userId, 'projects.retainer.update_config', {
      projectId: dueProjectA,
      cadence: 'monthly',
      hoursCap: '30.00',
      feeAmount: '12000000',
      feeCurrency: 'VND',
      autoRollover: true,
      nextCycleOn: '2026-04-01',
      renewalOn: '2027-12-31',
    });

    // Org A: opt-out (autoRollover = false) -> NEVER swept
    const { projectId: manualOnlyA } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Org A Manual Only',
      billingMode: 'retainer',
    });
    await exec(orgA.orgId, ownerA.userId, 'projects.retainer.update_config', {
      projectId: manualOnlyA,
      cadence: 'monthly',
      autoRollover: false,
      nextCycleOn: '2026-04-01',
    });

    // Org A: expired renewal -> NEVER swept
    const { projectId: expiredA } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Org A Expired Retainer',
      billingMode: 'retainer',
    });
    await exec(orgA.orgId, ownerA.userId, 'projects.retainer.update_config', {
      projectId: expiredA,
      cadence: 'monthly',
      autoRollover: true,
      nextCycleOn: '2026-04-01',
      renewalOn: '2026-03-31',
    });

    // 3) Org B: due opt-in retainer, then turn projects app OFF -> MUST be isolated/skipped
    const { projectId: dueProjectB } = await exec<{ projectId: string }>(orgB.orgId, ownerB.userId, 'projects.project.create', {
      name: 'Org B AppOff Retainer',
      billingMode: 'retainer',
    });
    await exec(orgB.orgId, ownerB.userId, 'projects.retainer.update_config', {
      projectId: dueProjectB,
      cadence: 'monthly',
      hoursCap: '20.00',
      feeAmount: '8000000',
      feeCurrency: 'VND',
      autoRollover: true,
      nextCycleOn: '2026-04-01',
      renewalOn: '2027-12-31',
    });
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(ownerB.userId), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // Worker scan returns ONLY dueProjectA (manualOnlyA, expiredA, and appOff Org B excluded)
    const dueRows = await workerPool.query<{ org_id: string; project_id: string }>(
      'SELECT org_id, project_id FROM ludy_projects.retainer_cycles_due(100)',
    );
    expect(dueRows.rows.map((r) => r.project_id)).toEqual([dueProjectA]);

    // First sweep creates 2026-04 for dueProjectA, advances next_cycle_on to 2026-05-01, and notifies ownerA
    const created1 = await sweepProjectsRetainerCycles({ runtime: workerRt, workerDb });
    expect(created1).toBe(1);

    // Verify notification sent to ownerA with PII-free detail
    await withAdmin(async (c) => {
      const notes = await c.query<{ kind: string; user_id: string; detail: Record<string, string> }>(
        `SELECT kind, user_id, detail
           FROM ludy_kernel.notification
          WHERE org_id = $1
            AND kind = 'projects.automation_alert'
            AND detail->>'triggerEvent' = 'projects.retainer.cycle_rolled_over'`,
        [orgA.orgId],
      );
      expect(notes.rows).toHaveLength(1);
      expect(notes.rows[0]?.user_id).toBe(ownerA.userId);
      expect(notes.rows[0]?.detail.projectId).toBe(dueProjectA);
      expect(notes.rows[0]?.detail.periodKey).toBe('2026-04');
    });

    // Verify manualOnlyA, expiredA, and Org B have 0 cycle milestones
    await withAdmin(async (c) => {
      const zeroCounts = await c.query<{ project_id: string }>(
        `SELECT project_id
           FROM ludy_projects.project_milestone
          WHERE project_id = ANY($1::uuid[])`,
        [[manualOnlyA, expiredA, dueProjectB]],
      );
      expect(zeroCounts.rows).toHaveLength(0);
    });

    // Turn projects back ON for Org B and set Org A's next_cycle_on to future -> sweep processes Org B cleanly
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project SET retainer_next_cycle_on = '2099-01-01'::date WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, dueProjectA],
      );
    });
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: true },
      { actor: asMfa(ownerB.userId), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const created2 = await sweepProjectsRetainerCycles({ runtime: workerRt, workerDb });
    expect(created2).toBe(1);

    // Move Org B's next_cycle_on to future too -> subsequent sweep creates 0
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project SET retainer_next_cycle_on = '2099-01-01'::date WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, dueProjectB],
      );
    });
    expect(await sweepProjectsRetainerCycles({ runtime: workerRt, workerDb })).toBe(0);
  });
});
