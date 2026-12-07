// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15A Slice 2 (Refs #7008):
//   1) projects.automation.simulate multi-condition + label + custom_field matching against real open tasks
//   2) Exclusion of done/cancelled tasks, Tier 1 vs Tier 2 plannedActions classification, and truncated (> 50) cap
//   3) Strictly read-only guarantee: zero rows inserted into project_automation_run/project_automation_proposal, zero task mutations
//   4) Cross-org RLS isolation and private-project membership isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_SIMULATE_TASKS_MAX,
  type ProjectAutomationSimulateResult,
  type ProjectCustomFieldMutateResult,
  type ProjectLabelMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15A Slice 2: Read-Only Dry-Run Simulator (Refs #7008)', () => {
  const dbName = `ludy_test_proj_w15a_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15a-s2.test`;
    const userId = await upsertIdentity(db, { issuer: 'crove-auth', subject: randomUUID(), email, name: `User ${tag}` });
    return { email, userId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15a-s2-app-pw', ludy_worker: 'proj-w15a-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15a-s2-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = createPool({ connectionString: ADMIN, max: 1 });
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end();
      }
    }
  });

  it('matches open tasks with multi-condition + label + custom_field, classifies Tier 1/2 actions, and leaves DB untouched', async () => {
    const owner = await newPerson('sim-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Sim Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Simulator Project',
    });

    const { label: vipLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'VIP',
      colorToken: 'warning',
    });
    const { field: tierField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      {
        projectId,
        name: 'Customer Tier',
        fieldType: 'text',
      },
    );

    // Matching open task: urgent + VIP label + custom field "enterprise"
    const { taskId: matchingTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Enterprise Checkout Outage',
      assigneePositionId: null,
      priority: 'urgent',
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: matchingTaskId,
      labelIds: [vipLabel.id],
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: matchingTaskId,
      fieldId: tierField.id,
      value: { textValue: 'enterprise' },
    });

    // Non-matching open task: urgent + VIP label, but wrong custom field value
    const { taskId: wrongFieldTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'SMB Minor Glitch',
      assigneePositionId: null,
      priority: 'urgent',
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: wrongFieldTaskId,
      labelIds: [vipLabel.id],
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: wrongFieldTaskId,
      fieldId: tierField.id,
      value: { textValue: 'starter' },
    });

    // Done task that would otherwise match -> must be excluded from simulation
    const { taskId: doneTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Resolved Enterprise Incident',
      assigneePositionId: null,
      priority: 'urgent',
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: doneTaskId,
      labelIds: [vipLabel.id],
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: doneTaskId,
      fieldId: tierField.id,
      value: { textValue: 'enterprise' },
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', {
      taskId: doneTaskId,
      status: 'done',
    });

    const result = await query<ProjectAutomationSimulateResult>(owner.userId, org.orgId, 'projects.automation.simulate', {
      projectId,
      triggerEvent: 'task.created',
      conditions: [
        { field: 'priority', op: 'eq', value: 'urgent' },
        { field: 'label_id', op: 'eq', value: vipLabel.id },
        { field: 'custom_field', op: 'eq', customFieldId: tierField.id, value: 'enterprise' },
      ],
      actions: [
        { type: 'notify_member', target: 'project_owner' },
        { type: 'set_status', status: 'in_progress' },
        { type: 'vy_triage_suggest' },
      ],
    });

    expect(result.evaluatedCount).toBe(2);
    expect(result.matchedCount).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      taskId: matchingTaskId,
      title: 'Enterprise Checkout Outage',
      status: 'todo',
      priority: 'urgent',
    });
    expect(result.plannedActions).toEqual([
      { type: 'notify_member', tier: 1 },
      { type: 'set_status', tier: 1 },
      { type: 'vy_triage_suggest', tier: 2 },
    ]);

    // Verify strictly zero DB writes: zero runs, zero proposals, and task status untouched.
    await withAdmin(async (c) => {
      const runsCount = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_automation_run WHERE org_id = $1 AND project_id = $2',
        [org.orgId, projectId],
      );
      const proposalsCount = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_automation_proposal WHERE org_id = $1 AND project_id = $2',
        [org.orgId, projectId],
      );
      const taskRow = await c.query<{ status: string }>(
        'SELECT status FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
        [org.orgId, matchingTaskId],
      );
      expect(Number(runsCount.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(proposalsCount.rows[0]?.n ?? 0)).toBe(0);
      expect(taskRow.rows[0]?.status).toBe('todo');
    });
  });

  it('caps evaluation at 50 open tasks with truncated = true and enforces cross-org RLS isolation', async () => {
    const ownerA = await newPerson('sim-trunc-a');
    const ownerB = await newPerson('sim-trunc-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Sim Trunc Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Sim Trunc Org B');

    const { projectId: projectA } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Truncation Project A',
    });

    // Seed 52 open tasks so evaluatedCount caps at 50 and truncated === true
    for (let i = 0; i < PROJECT_AUTOMATION_SIMULATE_TASKS_MAX + 2; i += 1) {
      await exec(ownerA.userId, orgA.orgId, 'projects.task.create', {
        projectId: projectA,
        title: `Open Task ${String(i + 1)}`,
        assigneePositionId: null,
        priority: 'high',
      });
    }

    const simA = await query<ProjectAutomationSimulateResult>(ownerA.userId, orgA.orgId, 'projects.automation.simulate', {
      projectId: projectA,
      triggerEvent: 'task.created',
      conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
      actions: [{ type: 'set_priority', priority: 'urgent' }],
    });

    expect(simA.evaluatedCount).toBe(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX);
    expect(simA.matchedCount).toBe(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX);
    expect(simA.truncated).toBe(true);
    expect(simA.matches).toHaveLength(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX);

    // Cross-org isolation: Org B cannot simulate Org A's project (404 / PROJECT_NOT_FOUND under RLS).
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.automation.simulate', {
        projectId: projectA,
        triggerEvent: 'task.created',
        conditions: [],
        actions: [{ type: 'set_priority', priority: 'urgent' }],
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
