// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 23 Slice 1 (#9408, Refs #9407):
//   1) task.due_soon triggerConfig (daysBefore 1..7), worker-only ludy_projects.automation_due_soon_due sweep,
//      dedup by (rule_id, task_id, due_on), edit recovery on skipped runs, and rescheduled dueOn re-fire
//   2) custom_field.changed outbox differential emission (single + bulk_update), optional fieldId filter,
//      inline chaining recursion bound (depth <= 2), and dry-run simulate support
//   3) ProjectTaskCard.goals direct alignment projection gated on projects_goals_enabled
//   4) Cross-tenant RLS and RBAC checks on triggerConfig & new triggers
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectAutomationDispatchResult,
  ProjectAutomationRuleView,
  ProjectAutomationRunsListResult,
  ProjectAutomationSimulateResult,
  ProjectBoard,
  ProjectCustomFieldMutateResult,
  ProjectGoalLinkResult,
  ProjectLabelMutateResult,
  ProjectTaskGoalAlignmentResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function derivedUuid(seed: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from('02f6f05288724a2b8f8e35c91f2a7714', 'hex'))
    .update(seed)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function vnMiddayIso(ymd: string): string {
  return new Date(`${ymd}T12:00:00+07:00`).toISOString();
}

suite('Projects Wave 23 Slice 1: task.due_soon, custom_field.changed & Task OKR Projection (#9408)', () => {
  const dbName = `ludy_test_proj_w23_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w23-s1.test`;
    const userId = await upsertIdentity(db, { issuer: 'crove-auth', subject: randomUUID(), email, name: `User ${tag}` });
    return { email, userId };
  }

  async function inviteAndAccept(
    ownerId: string,
    orgId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer',
  ) {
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

  async function vnDatePlusDays(days: number): Promise<string> {
    const { rows } = await sql<{ ymd: string }>`
      SELECT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${days}::int)::text AS ymd`.execute(adminDb);
    return rows[0]!.ymd;
  }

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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w23-s1-app-pw', ludy_worker: 'proj-w23-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w23-s1-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w23-s1-worker-pw';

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

  it('enforces task.due_soon window (1..7d), worker sweep definer, (rule_id, task_id, due_on) dedup, edit recovery, and reschedule re-fire', async () => {
    const owner = await newPerson('w23-due-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 23 Due Soon Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Due Soon Automation Project',
    });
    const { field: textField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Ghi chú SLA', fieldType: 'text' },
    );

    // Reject out-of-range daysBefore and cross-trigger triggerConfig mismatches.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Bad 0 days',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 0 },
        actions: [{ type: 'notify_member', target: 'assignee' }],
      }),
    ).rejects.toThrow();

    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Bad 8 days',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 8 },
        actions: [{ type: 'notify_member', target: 'assignee' }],
      }),
    ).rejects.toThrow();

    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Bad config on overdue',
        triggerEvent: 'task.overdue',
        triggerConfig: { daysBefore: 2 },
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      }),
    ).rejects.toThrow();

    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Bad fieldId on due_soon',
        triggerEvent: 'task.due_soon',
        triggerConfig: { fieldId: textField.id },
        actions: [{ type: 'notify_member', target: 'assignee' }],
      }),
    ).rejects.toThrow();

    // Non-worker role cannot invoke worker-only due_soon sweep definer.
    await expect(
      sql`SELECT org_id FROM ludy_projects.automation_due_soon_due(10)`.execute(db),
    ).rejects.toMatchObject({ code: '42501' });

    const { rule: rule2d } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Nhắc trước hạn 2 ngày',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 2 },
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      },
    );
    expect(rule2d.triggerConfig).toEqual({ daysBefore: 2 });

    const { rule: rule1d } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Nhắc trước hạn 1 ngày',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 1 },
        actions: [{ type: 'set_priority', priority: 'urgent' }],
        enabled: true,
      },
    );

    const duePlus2Ymd = await vnDatePlusDays(2);
    const duePlus5Ymd = await vnDatePlusDays(5);
    const duePlus1Ymd = await vnDatePlusDays(1);

    const { taskId: taskDue2d } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Việc sắp đến hạn 2 ngày',
      assigneePositionId: null,
      due: vnMiddayIso(duePlus2Ymd),
    });
    await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Việc còn 5 ngày mới đến hạn',
      assigneePositionId: null,
      due: vnMiddayIso(duePlus5Ymd),
    });
    const { taskId: doneTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Việc đã xong',
      assigneePositionId: null,
      due: vnMiddayIso(duePlus1Ymd),
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', { id: doneTask, status: 'done' });

    // Worker sweep returns ONLY taskDue2d (never taskDue5d or closed doneTask).
    const firstSweep = await sql<{ org_id: string; project_id: string; task_id: string; due_on: string }>`
      SELECT org_id, project_id, task_id, due_on::text AS due_on
        FROM ludy_projects.automation_due_soon_due(200)`.execute(workerDb);
    expect(firstSweep.rows.filter((r) => r.org_id === org.orgId)).toEqual([
      { org_id: org.orgId, project_id: projectId, task_id: taskDue2d, due_on: duePlus2Ymd },
    ]);

    // Dispatch with deterministic triggerEventId -> only rule2d runs (rule1d is outside 1-day window and leaves no poisoned run).
    const firstEventId = derivedUuid(`due_soon:${org.orgId}:${projectId}:${taskDue2d}:${duePlus2Ymd}`);
    const firstDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: taskDue2d,
        dueOn: duePlus2Ymd,
        triggerEventId: firstEventId,
        triggerEvent: 'task.due_soon',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(firstDispatch.evaluated).toBe(1);
    expect(firstDispatch.applied).toBe(1);
    expect(firstDispatch.skipped).toBe(0);

    // Repeat sweep and repeat dispatch with same (rule_id, task_id, due_on) produce ZERO duplicates.
    const secondSweep = await sql<{ org_id: string; task_id: string }>`
      SELECT org_id, task_id FROM ludy_projects.automation_due_soon_due(200)`.execute(workerDb);
    expect(secondSweep.rows.filter((r) => r.org_id === org.orgId)).toHaveLength(0);

    const dupDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: taskDue2d,
        dueOn: duePlus2Ymd,
        triggerEventId: firstEventId,
        triggerEvent: 'task.due_soon',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(dupDispatch.evaluated).toBe(0);
    expect(dupDispatch.applied).toBe(0);

    // Dry-run simulate filters open tasks by triggerConfig.daysBefore without mutating DB runs.
    const simResult = await query<ProjectAutomationSimulateResult>(
      owner.userId,
      org.orgId,
      'projects.automation.simulate',
      {
        projectId,
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 2 },
        conditions: [],
        actions: [{ type: 'notify_member', target: 'assignee' }],
      },
    );
    expect(simResult.matches.map((m) => m.taskId)).toEqual([taskDue2d]);

    // Move taskDue2d due date to tomorrow -> now matches both rule2d (new dueOn!) and rule1d cleanly.
    await exec(owner.userId, org.orgId, 'projects.task.set_dates', {
      projectId,
      taskId: taskDue2d,
      due: vnMiddayIso(duePlus1Ymd),
    });
    const thirdSweep = await sql<{ org_id: string; task_id: string; due_on: string }>`
      SELECT org_id, task_id, due_on::text AS due_on FROM ludy_projects.automation_due_soon_due(200)`.execute(workerDb);
    expect(thirdSweep.rows.filter((r) => r.org_id === org.orgId)).toEqual([
      { org_id: org.orgId, task_id: taskDue2d, due_on: duePlus1Ymd },
    ]);

    const rescheduledEventId = derivedUuid(`due_soon:${org.orgId}:${projectId}:${taskDue2d}:${duePlus1Ymd}`);
    const rescheduledDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: taskDue2d,
        dueOn: duePlus1Ymd,
        triggerEventId: rescheduledEventId,
        triggerEvent: 'task.due_soon',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(rescheduledDispatch.evaluated).toBe(2);
    expect(rescheduledDispatch.applied).toBe(2);

    // Test edit recovery on a skipped task.due_soon run: skip once, verify no re-sweep while unedited, then edit -> re-fires cleanly.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: rule2d.id,
      enabled: false,
    });
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: rule1d.id,
      enabled: false,
    });
    const { rule: conditionalDueRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Conditional due soon recovery',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 2 },
        conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      },
    );
    const { taskId: recoveryTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Recovery Task',
      assigneePositionId: null,
      priority: 'medium',
      due: vnMiddayIso(duePlus1Ymd),
    });
    const recEventId = derivedUuid(`due_soon:${org.orgId}:${projectId}:${recoveryTask}:${duePlus1Ymd}`);
    const skippedRec = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: recoveryTask, dueOn: duePlus1Ymd, triggerEventId: recEventId, triggerEvent: 'task.due_soon', depth: 0 },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(skippedRec.skipped).toBe(1);

    const beforeEditSweep = await sql<{ org_id: string; task_id: string }>`
      SELECT org_id, task_id FROM ludy_projects.automation_due_soon_due(200)`.execute(workerDb);
    expect(beforeEditSweep.rows.filter((r) => r.org_id === org.orgId && r.task_id === recoveryTask)).toHaveLength(0);

    // Edit rule after the skipped run so condition now matches.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: conditionalDueRule.id,
      conditions: [{ field: 'priority', op: 'eq', value: 'medium' }],
    });
    const afterEditSweep = await sql<{ org_id: string; task_id: string }>`
      SELECT org_id, task_id FROM ludy_projects.automation_due_soon_due(200)`.execute(workerDb);
    expect(afterEditSweep.rows.filter((r) => r.org_id === org.orgId && r.task_id === recoveryTask)).toHaveLength(1);

    const recoveredDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: recoveryTask, dueOn: duePlus1Ymd, triggerEventId: recEventId, triggerEvent: 'task.due_soon', depth: 0 },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(recoveredDispatch.applied).toBe(1);
    expect(recoveredDispatch.skipped).toBe(0);

    const ruleRuns = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId, ruleId: rule2d.id },
    );
    expect(ruleRuns.runs.map((r) => r.detail.dueOn).sort()).toEqual([duePlus1Ymd, duePlus2Ymd].sort());
  });

  it('emits differential custom_field_updated events, enforces fieldId filter and depth <= 2 chain guard, and projects TaskCard.goals', async () => {
    const owner = await newPerson('w23-cf-owner');
    const member = await newPerson('w23-cf-member');
    const outsider = await newPerson('w23-cf-outsider');

    const org = await createOrg(rt, asUser(owner.userId), 'Wave 23 Custom Field & OKR Org');
    const orgB = await createOrg(rt, asUser(outsider.userId), 'Wave 23 Foreign Org');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Custom Field & Goal Project',
    });
    const { projectId: projectB } = await exec<{ projectId: string }>(outsider.userId, orgB.orgId, 'projects.project.create', {
      name: 'Foreign Project',
    });

    const { field: fieldA } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Stage A',
      fieldType: 'text',
    });
    const { field: fieldB } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Stage B',
      fieldType: 'text',
    });
    const { field: fieldC } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Stage C',
      fieldType: 'text',
    });
    const { label: flaggedLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'Flagged CF',
      colorToken: 'warning',
    });

    const { taskId: t1 } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'CF Task 1',
      assigneePositionId: null,
    });
    const { taskId: t2 } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'CF Task 2',
      assigneePositionId: null,
    });

    // 1. Differential emission on single set_custom_field
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t1,
      fieldId: fieldA.id,
      value: { textValue: 'alpha' },
    });
    // Repeat identical value -> emits ZERO new event!
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t1,
      fieldId: fieldA.id,
      value: { textValue: 'alpha' },
    });
    const singleCfEvents = await sql<{ payload: Record<string, unknown> }>`
      SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = ${org.orgId}::uuid AND type = 'projects.task.custom_field_updated'`.execute(adminDb);
    expect(singleCfEvents.rows).toHaveLength(1);
    expect(singleCfEvents.rows[0]?.payload).toMatchObject({ projectId, taskId: t1, fieldId: fieldA.id });

    // 2. Differential emission on projects.task.bulk_update:
    // t1 already has fieldA='alpha', t2 doesn't; t2 gets fieldA='alpha' while t1 & t2 differ on fieldB='beta'.
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t2,
      fieldId: fieldB.id,
      value: { textValue: 'beta' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
      projectId,
      taskIds: [t1, t2],
      customFieldUpdates: [
        { fieldId: fieldA.id, value: { textValue: 'alpha' } },
        { fieldId: fieldB.id, value: { textValue: 'beta' } },
      ],
    });
    const bulkEvents = await sql<{ payload: Record<string, unknown> }>`
      SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = ${org.orgId}::uuid AND type = 'projects.task.bulk_updated'`.execute(adminDb);
    expect(bulkEvents.rows).toHaveLength(1);
    expect(bulkEvents.rows[0]?.payload).toMatchObject({
      projectId,
      customFieldIds: [fieldA.id, fieldB.id],
      customFieldUpdates: [
        { fieldId: fieldA.id, taskIds: [t2] },
        { fieldId: fieldB.id, taskIds: [t1] },
      ],
    });

    // Reject wake_mcp_agent on task.due_soon and custom_field.changed so no silent applied no-op is stored.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'No wake on due_soon',
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 2 },
        actions: [{ type: 'wake_mcp_agent', grantId: null }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'No wake on cf_changed',
        triggerEvent: 'custom_field.changed',
        actions: [{ type: 'wake_mcp_agent', grantId: null }],
      }),
    ).rejects.toMatchObject({ status: 422 });

    // 3. RBAC & cross-tenant isolation
    await expect(
      exec(member.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Member blocked',
        triggerEvent: 'custom_field.changed',
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      exec(outsider.userId, orgB.orgId, 'projects.automation.rule.create', {
        projectId: projectB,
        name: 'Foreign field blocked',
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: fieldA.id },
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      }),
    ).rejects.toMatchObject({ status: 422 });

    // 4. fieldId filter & chaining depth <= 2 termination
    const { rule: ruleFiltered } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Filter Field A -> label + set Field B',
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: fieldA.id },
        actions: [
          { type: 'add_label', labelId: flaggedLabel.id },
          { type: 'set_custom_field', fieldId: fieldB.id, textValue: 'from-A' },
        ],
        enabled: true,
      },
    );
    await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Chain Field B -> Field C',
      triggerEvent: 'custom_field.changed',
      triggerConfig: { fieldId: fieldB.id },
      actions: [{ type: 'set_custom_field', fieldId: fieldC.id, textValue: 'from-B' }],
      enabled: true,
    });
    await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Chain Field C -> Field A (stopped at depth 2)',
      triggerEvent: 'custom_field.changed',
      triggerConfig: { fieldId: fieldC.id },
      actions: [{ type: 'set_custom_field', fieldId: fieldA.id, textValue: 'looped' }],
      enabled: true,
    });

    const chainRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: t1,
        fieldId: fieldA.id,
        triggerEventId: randomUUID(),
        triggerEvent: 'custom_field.changed',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    // depth 0 (ruleFiltered on fieldA) -> depth 1 (rule B->C) -> depth 2 (rule C->A) -> halts before depth 3!
    expect(chainRes.applied).toBe(3);

    const allCfRuns = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId },
    );
    expect(allCfRuns.runs.map((r) => r.depth).sort()).toEqual([0, 1, 2]);
    expect(allCfRuns.runs.every((r) => r.depth <= 2)).toBe(true);
    expect(ruleFiltered.triggerConfig).toEqual({ fieldId: fieldA.id });

    // Depth 3 direct dispatch rejected cleanly by contract validation.
    await expect(
      workerRt.execute(
        'projects.automation.dispatch',
        {
          projectId,
          taskId: t1,
          fieldId: fieldA.id,
          triggerEventId: randomUUID(),
          triggerEvent: 'custom_field.changed',
          depth: 3,
        },
        { actor: asSystem(), orgId: org.orgId },
      ),
    ).rejects.toThrow();

    // 5. Disabling a rule whose tracked custom field was later archived works (freeing cap slot), while re-enabling refuses;
    //    custom_field.changed dispatch after task removal from project skips safely without FK error.
    const { field: tempField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Temp Field',
      fieldType: 'text',
    });
    const { rule: archivedFieldRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Watch Temp Field',
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: tempField.id },
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      },
    );
    await exec(owner.userId, org.orgId, 'projects.custom_field.archive', { projectId, fieldId: tempField.id });
    const renamedEnabledRule = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.update',
      {
        projectId,
        ruleId: archivedFieldRule.id,
        name: 'Watch Temp Field (Renamed)',
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: tempField.id },
      },
    );
    expect(renamedEnabledRule.rule.name).toBe('Watch Temp Field (Renamed)');
    expect(renamedEnabledRule.rule.triggerConfig).toEqual({ fieldId: tempField.id });
    const disabledRule = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.update',
      { projectId, ruleId: archivedFieldRule.id, enabled: false },
    );
    expect(disabledRule.rule.enabled).toBe(false);
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
        projectId,
        ruleId: archivedFieldRule.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ status: 422 });

    const { taskId: orphanTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Removed From Project',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'projects.task.remove', { projectId, taskId: orphanTaskId });
    const orphanDispatch = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: orphanTaskId,
        fieldId: fieldB.id,
        triggerEventId: randomUUID(),
        triggerEvent: 'custom_field.changed',
        depth: 0,
      },
      { actor: asSystem(), orgId: org.orgId },
    );
    expect(orphanDispatch.evaluated).toBe(0);
    expect(orphanDispatch.applied).toBe(0);

    // 6. ProjectTaskCard.goals + projects.task.goal_alignment projection (beyond 300-card board limit): hidden OFF, populated ON.
    const boardOff = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    expect(boardOff.goalsEnabled).toBe(false);
    expect(boardOff.tasks.find((t) => t.id === t1)?.goals).toBeUndefined();
    const alignOff = await query<ProjectTaskGoalAlignmentResult>(owner.userId, org.orgId, 'projects.task.goal_alignment', {
      projectId,
      taskId: t1,
    });
    expect(alignOff.goalsEnabled).toBe(false);
    expect(alignOff.directGoals).toEqual([]);

    await exec(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });
    const { goalId } = await exec<{ goalId: string }>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Tăng tốc triển khai Q3',
      quarter: '2027-Q3',
    });
    const link = await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId,
      taskId: t1,
    });
    expect(link.taskId).toBe(t1);

    const boardOn = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    expect(boardOn.goalsEnabled).toBe(true);
    expect(boardOn.tasks.find((t) => t.id === t1)?.goals).toEqual([
      expect.objectContaining({ id: goalId, linkId: link.linkId, title: 'Tăng tốc triển khai Q3', quarter: '2027-Q3' }),
    ]);
    expect(boardOn.tasks.find((t) => t.id === t2)?.goals).toEqual([]);

    const alignOn = await query<ProjectTaskGoalAlignmentResult>(owner.userId, org.orgId, 'projects.task.goal_alignment', {
      projectId,
      taskId: t1,
    });
    expect(alignOn.goalsEnabled).toBe(true);
    expect(alignOn.directGoals).toEqual([
      expect.objectContaining({ id: goalId, linkId: link.linkId, title: 'Tăng tốc triển khai Q3', quarter: '2027-Q3' }),
    ]);
  });
});
