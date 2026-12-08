// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15E Slice 3 (#7479, Refs #7475):
//   1) projects.goal.checkin / projects.goal.update emit projects.goal.health_changed only when health changes
//   2) goal.health_changed dispatches deterministic actions with goal_health condition matching & skipping
//   3) cycle.started and milestone.completed dispatch deterministic actions cleanly with taskId: null
//   4) task-only actions and invalid conditions are rejected on project-level triggers
//   5) cross-tenant and unauthorized access denied under RLS
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectAutomationDispatchResult,
  ProjectAutomationRuleView,
  ProjectAutomationRunsListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15E Slice 3: Goal Health, Cycle Start & Milestone Completed Triggers (#7479)', () => {
  const dbName = `ludy_test_proj_w15e_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let adminPool: Pool | undefined;
  let db: Db;
  let workerDb: Db;
  let adminDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = () => ({ type: 'system' as const, component: 'projects.automations' });

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15e-s3.test`;
    const userId = await upsertIdentity(db, { issuer: 'crove-auth', subject: randomUUID(), email, name: `User ${tag}` });
    return { email, userId };
  }

  async function inviteAndAccept(ownerId: string, orgId: string, email: string, userId: string, role: 'admin' | 'member' | 'viewer') {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15e-s3-app-pw', ludy_worker: 'proj-w15e-s3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15e-s3-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w15e-s3-worker-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    adminDb = createDb(adminPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(workerDb, { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('emits projects.goal.health_changed only when health changes and dispatches goal_health rules', async () => {
    const owner = await newPerson('w15e-s3-goal-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15E Goal Org');

    await exec(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Q4 Revenue Project',
    });

    const { goalId } = await exec<{ goalId: string }>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Tang truong doanh thu Q4',
      health: 'on_track',
    });

    await exec(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId,
    });

    // Check-in with the same health (on_track -> on_track) must NOT emit projects.goal.health_changed.
    await exec(owner.userId, org.orgId, 'projects.goal.checkin', {
      goalId,
      health: 'on_track',
      note: 'Van on dinh',
    });

    const beforeEvents = await sql<{ type: string; payload: Record<string, unknown> }>`
      SELECT type, payload
        FROM ludy_kernel.outbox_event
       WHERE org_id = ${org.orgId}::uuid
         AND type = 'projects.goal.health_changed'`.execute(adminDb);
    expect(beforeEvents.rows).toHaveLength(0);

    // Check-in changing health (on_track -> at_risk) MUST emit projects.goal.health_changed.
    await exec(owner.userId, org.orgId, 'projects.goal.checkin', {
      goalId,
      health: 'at_risk',
      note: 'Cham tien do trien khai',
    });

    // Direct goal.update changing health (at_risk -> off_track) MUST also emit projects.goal.health_changed.
    await exec(owner.userId, org.orgId, 'projects.goal.update', {
      goalId,
      health: 'off_track',
    });

    const emitted = await sql<{ type: string; payload: Record<string, unknown> }>`
      SELECT type, payload
        FROM ludy_kernel.outbox_event
       WHERE org_id = ${org.orgId}::uuid
         AND type = 'projects.goal.health_changed'
       ORDER BY created_at ASC, id ASC`.execute(adminDb);
    expect(emitted.rows).toHaveLength(2);
    expect(emitted.rows[0]?.payload).toEqual({
      goalId,
      projectIds: [projectId],
      previousHealth: 'on_track',
      health: 'at_risk',
    });
    expect(emitted.rows[1]?.payload).toEqual({
      goalId,
      projectIds: [projectId],
      previousHealth: 'at_risk',
      health: 'off_track',
    });

    // Create a goal.health_changed rule gated on goal_health IN ['at_risk', 'off_track'].
    const { rule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Canh bao muc tieu rui ro',
        triggerEvent: 'goal.health_changed',
        conditions: [{ field: 'goal_health', op: 'in', value: ['at_risk', 'off_track'] }],
        actions: [
          { type: 'notify_member', target: 'project_owner' },
          { type: 'create_task', title: 'Ra soat muc tieu cham tien do', priority: 'high' },
        ],
        enabled: true,
      },
    );
    expect(rule.triggerEvent).toBe('goal.health_changed');

    // Dispatch with goalHealth = on_track -> skipped!
    const skippedDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        goalId,
        goalHealth: 'on_track',
        triggerEventId: randomUUID(),
        triggerEvent: 'goal.health_changed',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(skippedDispatch.evaluated).toBe(1);
    expect(skippedDispatch.applied).toBe(0);
    expect(skippedDispatch.skipped).toBe(1);

    // Dispatch with goalHealth = at_risk -> applied!
    const appliedDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        goalId,
        goalHealth: 'at_risk',
        triggerEventId: randomUUID(),
        triggerEvent: 'goal.health_changed',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(appliedDispatch.evaluated).toBe(1);
    expect(appliedDispatch.applied).toBe(1);

    const runs = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId, ruleId: rule.id },
    );
    expect(runs.runs).toHaveLength(2);
    const appliedRun = runs.runs.find((r) => r.status === 'applied');
    expect(appliedRun?.triggerEvent).toBe('goal.health_changed');
    expect(appliedRun?.detail.goalId).toBe(goalId);
    expect(appliedRun?.detail.goalHealth).toBe('at_risk');
    expect(appliedRun?.taskId).toBeTruthy();
  });

  it('dispatches cycle.started and milestone.completed rules cleanly with taskId: null', async () => {
    const owner = await newPerson('w15e-s3-cycle-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15E Cycle Milestone Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Sprint & Milestone Project',
    });

    const { cycle } = await exec<{ cycle: { id: string } }>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 1',
      startsOn: '2026-12-01',
      endsOn: '2026-12-14',
    });
    await exec(owner.userId, org.orgId, 'projects.cycle.start', {
      projectId,
      cycleId: cycle.id,
    });

    const { milestone } = await exec<{ milestone: { id: string } }>(
      owner.userId,
      org.orgId,
      'projects.milestone.create',
      {
        projectId,
        name: 'Ra mat ban Beta',
        targetOn: '2026-12-20',
      },
    );
    await exec(owner.userId, org.orgId, 'projects.milestone.update', {
      projectId,
      milestoneId: milestone.id,
      status: 'completed',
    });

    // Verify milestone.updated outbox event carries previousStatus for clean transition detection.
    const msEvents = await sql<{ payload: Record<string, unknown> }>`
      SELECT payload
        FROM ludy_kernel.outbox_event
       WHERE org_id = ${org.orgId}::uuid
         AND type = 'projects.milestone.updated'`.execute(adminDb);
    expect(msEvents.rows).toHaveLength(1);
    expect(msEvents.rows[0]?.payload).toMatchObject({
      projectId,
      milestoneId: milestone.id,
      status: 'completed',
      previousStatus: 'planned',
    });

    const { rule: cycleRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Khoi dong chu ky',
        triggerEvent: 'cycle.started',
        conditions: [],
        actions: [
          { type: 'create_task', title: 'Hop khoi dong chu ky', priority: 'medium' },
          { type: 'notify_member', target: 'project_owner' },
        ],
        enabled: true,
      },
    );

    const { rule: milestoneRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Thong bao hoan thanh cot moc',
        triggerEvent: 'milestone.completed',
        conditions: [],
        actions: [
          { type: 'notify_member', target: 'project_owner' },
          { type: 'emit_webhook', url: 'https://hooks.example.test/milestone' },
        ],
        enabled: true,
      },
    );

    const cycleRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        cycleId: cycle.id,
        triggerEventId: randomUUID(),
        triggerEvent: 'cycle.started',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(cycleRes.applied).toBe(1);

    const msRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        milestoneId: milestone.id,
        triggerEventId: randomUUID(),
        triggerEvent: 'milestone.completed',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(msRes.applied).toBe(1);
    expect(msRes.pendingWebhooks).toHaveLength(1);
    expect(msRes.pendingWebhooks[0]?.taskId).toBeNull();
    expect(msRes.pendingWebhooks[0]?.triggerEvent).toBe('milestone.completed');

    const runs = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId },
    );
    const cycleRun = runs.runs.find((r) => r.ruleId === cycleRule.id);
    const msRun = runs.runs.find((r) => r.ruleId === milestoneRule.id);
    expect(cycleRun?.status).toBe('applied');
    expect(cycleRun?.detail.cycleId).toBe(cycle.id);
    expect(msRun?.status).toBe('applied');
    expect(msRun?.taskId).toBeNull();
    expect(msRun?.detail.milestoneId).toBe(milestone.id);
  });

  it('rejects task-only actions and invalid conditions on project-level triggers, and enforces RLS', async () => {
    const owner = await newPerson('w15e-s3-sec-owner');
    const viewer = await newPerson('w15e-s3-sec-viewer');
    const outsider = await newPerson('w15e-s3-sec-outsider');

    const orgA = await createOrg(rt, asUser(owner.userId), 'Wave 15E Security Org A');
    const orgB = await createOrg(rt, asUser(outsider.userId), 'Wave 15E Security Org B');
    await inviteAndAccept(owner.userId, orgA.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, orgA.orgId, 'projects.project.create', {
      name: 'Protected Automation Project',
    });

    // Reject task-only action (set_status) on goal.health_changed, cycle.started, milestone.completed.
    for (const triggerEvent of ['goal.health_changed', 'cycle.started', 'milestone.completed'] as const) {
      await expect(
        exec(owner.userId, orgA.orgId, 'projects.automation.rule.create', {
          projectId,
          name: `Invalid task action ${triggerEvent}`,
          triggerEvent,
          conditions: [],
          actions: [{ type: 'set_status', status: 'done' }],
          enabled: true,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_INVALID_RULE' });
    }

    // Reject task condition on cycle.started.
    await expect(
      exec(owner.userId, orgA.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Invalid condition on cycle.started',
        triggerEvent: 'cycle.started',
        conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_INVALID_RULE' });

    // Reject goal_health condition on task.created.
    await expect(
      exec(owner.userId, orgA.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Invalid goal_health on task.created',
        triggerEvent: 'task.created',
        conditions: [{ field: 'goal_health', op: 'eq', value: 'at_risk' }],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_INVALID_RULE' });

    // Viewer cannot create rule.
    await expect(
      exec(viewer.userId, orgA.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Viewer forbidden rule',
        triggerEvent: 'cycle.started',
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-tenant outsider cannot create rule or read runs on orgA's project.
    await expect(
      exec(outsider.userId, orgB.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Cross tenant rule',
        triggerEvent: 'milestone.completed',
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });

    await expect(
      query(outsider.userId, orgB.orgId, 'projects.automation.runs.list', { projectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });
});
