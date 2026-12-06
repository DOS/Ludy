// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 13 Slice 3 (#6621, Refs #6617, ADR-0066 D-3):
//   1) Rule CRUD, 25 enabled rules/project cap, RBAC (owner/admin/project_owner vs member/viewer/agent), HTTPS webhook validation
//   2) Tier 1 deterministic dispatch (conditions, set_priority, set_status, set_column, add_label, set_custom_field,
//      create_subtasks_from_template, move_to_next_cycle, notify_member), idempotency, depth <= 2 guard,
//      and active agent lease respect (TASK_CHECKED_OUT -> deferred_locked)
//   3) Outbox relay hooks (queue_webhook, queue_wake) + ID-only MCP wake (projects.automation_wake, company grants only, member grants refused)
//   4) Human approval queue (project_automation_proposal approve/reject, tainted = true), private project #2604 isolation,
//      AI-off Vy gate, PDPL find/erase, export snapshot, and org_purge cleanup
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, type McpWakeProjectsTargets, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_RULES_ENABLED_MAX,
  PROJECTS_AUTOMATION_WAKE_TYPE,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationProposalApproveResult,
  type ProjectAutomationProposalView,
  type ProjectAutomationRuleView,
  type ProjectAutomationRulesListResult,
  type ProjectAutomationRunsListResult,
  type ProjectBoard,
  type ProjectCustomFieldMutateResult,
  type ProjectCycleMutateResult,
  type ProjectLabelMutateResult,
  type ProjectPortalLinkMutateResult,
  type ProjectTaskCreateSubIssueResult,
} from '@ludy/kernel-contract';
import { type AgentActor, defineCommand, Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

suite('Projects Pro Wave 13 Slice 3: Automations Engine, @Vy Proposals & ID-Only MCP Wake (#6621)', () => {
  const dbName = `ludy_test_proj_w13_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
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

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w13-s3.test`;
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

  async function seedAgentAndRun(orgId: string, createdBy: string): Promise<{ positionId: string; runId: string; actor: AgentActor }> {
    const agentId = randomUUID();
    const positionId = randomUUID();
    const runId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, 'org_chart', 'R1', 'active', $4)`,
        [orgId, agentId, `Agent-${agentId.slice(0, 8)}`, createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, le_scope, status)
         VALUES ($1, $2, 'Vai trò AI', 'finance', 'finance.chief_accountant', $3, ARRAY['*']::text[], 'active')`,
        [orgId, positionId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
    });
    return { positionId, runId, actor: { type: 'agent', agentId, runId } };
  }

  async function seedWakeGrant(orgId: string, userId: string, kind: 'company' | 'member') {
    const grantId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, member_id, kind, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Automation Wake Client', 'wake.example.com', ARRAY['ludy.read'], $7, now(), now() + interval '30 days', $3)`,
        [orgId, grantId, userId, kind === 'member' ? userId : null, kind, `client-${grantId}`, `oauth-${grantId}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant_wake (org_id, grant_id, url, enabled, secret_sealed, secret_hint, created_by)
         VALUES ($1, $2, 'https://wake.example.com/hook', true, '{"keyId":"k1","envelope":"enc"}'::jsonb, 'whk_1234abcd', $3)`,
        [orgId, grantId, userId],
      );
    });
    return grantId;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w13-s3-app-pw', ludy_worker: 'proj-w13-s3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w13-s3-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w13-s3-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const testOrgPurgeCommand = defineCommand({
      name: 'kernel.org.purge',
      input: z.strictObject({ minDays: z.number().int() }),
      risk: 'R3',
      sideEffect: 'irreversible',
      access: 'system',
      handler: async (ctx, input): Promise<{ outcome: string }> => {
        const { rows } = await sql<{ outcome: string }>`
          SELECT outcome FROM ludy_kernel.org_purge(${input.minDays}::int)`.execute(ctx.trx);
        return { outcome: rows[0]?.outcome ?? '' };
      },
    });

    workerRt = new Runtime(createDb(workerPool), { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands, testOrgPurgeCommand],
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

  it('enforces 25 enabled rules/project cap, manager RBAC, HTTPS webhook checks, and blocks agent queries', async () => {
    const owner = await newPerson('auto-owner');
    const admin = await newPerson('auto-admin');
    const member = await newPerson('auto-member');
    const viewer = await newPerson('auto-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Automations Cap Org');
    await inviteAndAccept(owner.userId, org.orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Automation Cap Project',
    });

    // Member & viewer cannot create rules; owner & admin can.
    for (const actorId of [member.userId, viewer.userId]) {
      await expect(
        exec(actorId, org.orgId, 'projects.automation.rule.create', {
          projectId,
          name: 'Unauthorized Rule',
          triggerEvent: 'task.created',
          actions: [{ type: 'set_priority', priority: 'high' }],
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Reject insecure non-HTTPS or credentialed webhook URLs.
    for (const badUrl of ['http://hooks.example.com/auto', 'https://user:pass@hooks.example.com/auto']) {
      await expect(
        exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
          projectId,
          name: 'Bad Webhook',
          triggerEvent: 'task.created',
          actions: [{ type: 'emit_webhook', url: badUrl }],
        }),
      ).rejects.toThrow();
    }

    // Create 25 enabled rules -> 26th enabled rejected with PROJECT_AUTOMATION_RULES_MAX.
    const rules: ProjectAutomationRuleView[] = [];
    for (let i = 0; i < PROJECT_AUTOMATION_RULES_ENABLED_MAX; i += 1) {
      const actorId = i % 2 === 0 ? owner.userId : admin.userId;
      const res = await exec<{ rule: ProjectAutomationRuleView }>(actorId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: `Enabled Rule ${String(i + 1)}`,
        triggerEvent: 'task.created',
        actions: [{ type: 'set_priority', priority: 'medium' }],
      });
      rules.push(res.rule);
    }

      await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
        projectId,
        name: 'Overflow Enabled 26',
        triggerEvent: 'task.created',
        actions: [{ type: 'set_priority', priority: 'high' }],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RULE_LIMIT', status: 422 });

    // Creating disabled 26th succeeds, and disabling 1 frees an enabled slot.
    const disabled26 = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Disabled 26',
      triggerEvent: 'task.created',
      actions: [{ type: 'set_priority', priority: 'low' }],
      enabled: false,
    });
    expect(disabled26.rule.enabled).toBe(false);

    await exec(admin.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: rules[0]!.id,
      enabled: false,
    });
    const enabled26 = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: disabled26.rule.id,
      enabled: true,
    });
    expect(enabled26.rule.enabled).toBe(true);

    // Re-enabling the disabled slot while back at 25 rejects cleanly.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
        projectId,
        ruleId: rules[0]!.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RULE_LIMIT', status: 422 });

    const listed = await query<ProjectAutomationRulesListResult>(member.userId, org.orgId, 'projects.automation.rule.list', {
      projectId,
    });
    expect(listed.enabledCount).toBe(PROJECT_AUTOMATION_RULES_ENABLED_MAX);
    expect(listed.rules).toHaveLength(PROJECT_AUTOMATION_RULES_ENABLED_MAX + 1);

    // Deleting a rule works cleanly for managers.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.delete', {
      projectId,
      ruleId: rules[1]!.id,
    });

    // Agent actor blocked from automation rule/run/proposal reads.
    const { actor: agentActor } = await seedAgentAndRun(org.orgId, owner.userId);
    for (const q of ['projects.automation.rule.list', 'projects.automation.runs.list', 'projects.automation.proposal.list']) {
      await expect(rt.query(q, { projectId }, { actor: agentActor, orgId: org.orgId })).rejects.toMatchObject({ status: 403 });
    }
  });

  it('executes Tier 1 deterministic actions, enforces idempotency and depth <= 2, and defers agent-checked-out tasks', async () => {
    const owner = await newPerson('disp-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Dispatch Engine Org');
    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dispatch Project',
    });
    await exec(owner.userId, org.orgId, 'projects.column.init_defaults', { projectId });
    const board = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    const boardColumns = board.columns ?? [];
    const inProgressCol = boardColumns.find((c) => c.taskStatus === 'in_progress') ?? boardColumns[1]!;

    const { label: urgentLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'escalated',
      colorToken: 'warning',
    });
    const { field: budgetField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Escalation Budget',
      fieldType: 'money',
    });
    const { cycle: cycle1 } = await exec<ProjectCycleMutateResult>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 1',
      startsOn: '2027-06-01',
      endsOn: '2027-06-14',
    });
    await exec(owner.userId, org.orgId, 'projects.cycle.start', { projectId, cycleId: cycle1.id });
    const { cycle: cycle2 } = await exec<ProjectCycleMutateResult>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 2',
      startsOn: '2027-06-15',
      endsOn: '2027-06-28',
    });

    // Rule matching high priority tasks -> escalates priority to urgent, sets column, adds label, sets money field, creates subtasks, moves to next cycle, notifies owner.
    const { rule: escalationRule } = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Escalate High Priority Tasks',
      triggerEvent: 'task.created',
      conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
      actions: [
        { type: 'set_priority', priority: 'urgent' },
        { type: 'set_column', columnId: inProgressCol.id },
        { type: 'add_label', labelId: urgentLabel.id },
        { type: 'set_custom_field', fieldId: budgetField.id, numericValue: '2500000.50', currencyCode: 'VND' },
        { type: 'create_subtasks_from_template', titles: ['Verify Root Cause', 'Draft Hotfix'] },
      ],
    });
    const { rule: cycleAndNotifyRule } = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Shift Cycle And Notify',
      triggerEvent: 'task.created',
      conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
      actions: [
        { type: 'move_to_next_cycle' },
        { type: 'notify_member', target: 'project_owner' },
      ],
    });

    const { taskId: t1 } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Critical Customer Bug',
      assigneePositionId: null,
      priority: 'high',
      cycleId: cycle1.id,
    });

    const eventId = randomUUID();
    const sysActor = { type: 'system' as const, component: 'projects.automations' };
    const dispatchRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: t1,
        triggerEventId: eventId,
        triggerEvent: 'task.created',
        depth: 0,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatchRes.evaluated).toBe(2);
    expect(dispatchRes.applied).toBe(2);
    expect(dispatchRes.deferredLocked).toBe(0);

    // Verify all deterministic mutations landed cleanly.
    await withAdmin(async (c) => {
      const pt = await c.query<{
        id: string;
        priority: string;
        column_id: string;
        cycle_id: string | null;
      }>(
        `SELECT pt.id, pt.priority, pt.column_id, pt.cycle_id
         FROM ludy_projects.project_task pt
         WHERE pt.org_id = $1 AND pt.task_id = $2`,
        [org.orgId, t1],
      );
      expect(pt.rows[0]?.priority).toBe('urgent');
      expect(pt.rows[0]?.column_id).toBe(inProgressCol.id);
      expect(pt.rows[0]?.cycle_id).toBe(cycle2.id);

      const fv = await c.query<{ numeric_value: string | null; currency_code: string | null }>(
        `SELECT numeric_value::text AS numeric_value, currency_code
         FROM ludy_projects.project_task_field_value
         WHERE org_id = $1 AND task_id = $2 AND field_id = $3`,
        [org.orgId, t1, budgetField.id],
      );
      expect(fv.rows[0]?.numeric_value).toBe('2500000.5000');
      expect(fv.rows[0]?.currency_code).toBe('VND');

      const lbl = await c.query<{ label_id: string }>(
        `SELECT label_id FROM ludy_projects.project_task_label WHERE org_id = $1 AND project_task_id = $2`,
        [org.orgId, pt.rows[0]!.id],
      );
      expect(lbl.rows.map((r) => r.label_id)).toContain(urgentLabel.id);

      const subs = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_task WHERE org_id = $1 AND parent_project_task_id = $2`,
        [org.orgId, pt.rows[0]!.id],
      );
      expect(subs.rows[0]?.n).toBe(2);

      const notifs = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.notification WHERE org_id = $1 AND user_id = $2`,
        [org.orgId, owner.userId],
      );
      expect(notifs.rows[0]?.n).toBeGreaterThanOrEqual(1);
    });

    // Idempotent retry of same (ruleId, triggerEventId) does not re-apply.
    const retryRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: t1,
        triggerEventId: eventId,
        triggerEvent: 'task.created',
        depth: 0,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(retryRes.applied).toBe(0);
    expect(retryRes.evaluated).toBe(0);

    // Recursion depth > 2 rejected cleanly.
    await expect(
      workerRt.execute(
        'projects.automation.dispatch',
        {
          projectId,
          taskId: t1,
          triggerEventId: randomUUID(),
          triggerEvent: 'task.created',
          depth: 3,
        },
        { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    // Active agent lease check: checked-out task MUST NOT be mutated -> records deferred_locked + TASK_CHECKED_OUT.
    const { positionId, runId } = await seedAgentAndRun(org.orgId, owner.userId);
    const { taskId: lockedTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Agent Leased Task',
      priority: 'high',
      assigneePositionId: positionId,
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task SET checkout_run_id = $1, lock_expires_at = now() + interval '1 hour' WHERE org_id = $2 AND id = $3`,
        [runId, org.orgId, lockedTask],
      );
    });

    const lockedEventId = randomUUID();
    const lockedRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: lockedTask,
        triggerEventId: lockedEventId,
        triggerEvent: 'task.created',
        depth: 1,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(lockedRes.applied).toBe(0);
    expect(lockedRes.deferredLocked).toBe(2);

    const runs = await query<ProjectAutomationRunsListResult>(owner.userId, org.orgId, 'projects.automation.runs.list', {
      projectId,
      ruleId: escalationRule.id,
    });
    const deferredRun = runs.runs.find((r) => r.triggerEventId === lockedEventId);
    expect(deferredRun?.status).toBe('deferred_locked');
    expect(deferredRun?.errorCode).toBe('TASK_CHECKED_OUT');

    // Keep unused ref clean.
    expect(cycleAndNotifyRule.id).toBeDefined();

    // Chained recursion (depth 0 task.created -> set_priority urgent -> depth 1 task.priority_changed -> add_label) + multi-day overdue definer.
    const { label: chainedLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'Auto-Priority-Chain',
      colorToken: 'label-purple',
    });
    const { rule: priorityChainRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Chain Label On Urgent Priority',
        triggerEvent: 'task.priority_changed',
        conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
        actions: [{ type: 'add_label', labelId: chainedLabel.id }],
      },
    );
    const { taskId: tChained } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Trigger Chained Priority Rule',
      assigneePositionId: null,
      priority: 'high',
      cycleId: cycle1.id,
    });
    const chainEventId = randomUUID();
    const chainRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: tChained,
        triggerEventId: chainEventId,
        triggerEvent: 'task.created',
        depth: 0,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(chainRes.applied).toBe(3);

    await withAdmin(async (c) => {
      const lblRows = await c.query<{ label_id: string }>(
        `SELECT l.label_id
         FROM ludy_projects.project_task_label l
         JOIN ludy_projects.project_task pt ON pt.org_id = l.org_id AND pt.id = l.project_task_id
         WHERE pt.org_id = $1 AND pt.task_id = $2`,
        [org.orgId, tChained],
      );
      expect(lblRows.rows.map((r) => r.label_id)).toContain(chainedLabel.id);
    });

    const chainRuns = await query<ProjectAutomationRunsListResult>(owner.userId, org.orgId, 'projects.automation.runs.list', {
      projectId,
      ruleId: priorityChainRule.id,
    });
    const chainedRun = chainRuns.runs.find((r) => r.taskId === tChained);
    expect(chainedRun?.status).toBe('applied');
    expect(chainedRun?.depth).toBe(1);
    expect(chainedRun?.triggerEventId).not.toBe(chainEventId);

    const chainReplay = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: tChained,
        triggerEventId: chainEventId,
        triggerEvent: 'task.created',
        depth: 0,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(chainReplay.evaluated).toBe(0);
    expect(chainReplay.applied).toBe(0);

    // Overdue sweep definer returns due timestamp for multi-day idempotent dispatch keying.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Overdue Alert',
      triggerEvent: 'task.overdue',
      actions: [{ type: 'notify_member', target: 'project_owner' }],
    });
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.task SET due = now() - interval '2 days' WHERE org_id = $1 AND id = $2`, [org.orgId, tChained]);
    });
    const overdueDue = await workerPool!.query<{ org_id: string; project_id: string; task_id: string; due: Date }>(
      `SELECT org_id, project_id, task_id, due FROM ludy_projects.automation_overdue_due(20)`,
    );
    const dueMatch = overdueDue.rows.find((r) => r.task_id === tChained);
    expect(dueMatch).toBeDefined();
    expect(dueMatch?.due instanceof Date).toBe(true);

    // Semantic priority ranking (low < high <= urgent) and armed overdue threshold (skip before threshold without poisoning idempotency).
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Overdue High Rank Threshold',
      triggerEvent: 'task.overdue',
      conditions: [
        { field: 'priority', op: 'gte', value: 'high' },
        { field: 'overdue_days', op: 'gte', value: 5 },
      ],
      actions: [{ type: 'notify_member', target: 'project_owner' }],
    });
    const { taskId: tLowOverdue } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Low Priority Overdue Task',
      assigneePositionId: null,
      priority: 'low',
    });
    const overdueKey = randomUUID();
    const lowDay6 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: tLowOverdue, triggerEventId: randomUUID(), triggerEvent: 'task.overdue', overdueDays: 6, depth: 0 },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    // Only unconditional Overdue Alert fires on priority=low; gte high rank rule stays false for low.
    expect(lowDay6.applied).toBe(1);

    const urgentDay2 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: tChained, triggerEventId: overdueKey, triggerEvent: 'task.overdue', overdueDays: 2, depth: 0 },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(urgentDay2.applied).toBe(1);

    const urgentDay6 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: tChained, triggerEventId: overdueKey, triggerEvent: 'task.overdue', overdueDays: 6, depth: 0 },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(urgentDay6.applied).toBe(1);

    const urgentDay7 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      { projectId, taskId: tChained, triggerEventId: overdueKey, triggerEvent: 'task.overdue', overdueDays: 7, depth: 0 },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(urgentDay7.evaluated).toBe(0);
    expect(urgentDay7.applied).toBe(0);
  });

  it('queues outbox webhook & ID-only MCP wake events, honors company grants, and refuses member grants or payload text', async () => {
    const owner = await newPerson('wake-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'MCP Wake Automations Org');
    const companyGrantId = await seedWakeGrant(org.orgId, owner.userId, 'company');
    const memberGrantId = await seedWakeGrant(org.orgId, owner.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Confidential Secret Name For Wake',
    });

    const { taskId: parentTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Sensitive Task Title Must Never Wake',
      assigneePositionId: null,
      priority: 'high',
    });
    const sub1 = await exec<ProjectTaskCreateSubIssueResult>(owner.userId, org.orgId, 'projects.task.create_sub_issue', {
      projectId,
      parentTaskId: parentTask,
      title: 'Child Step',
    });
    expect(sub1.taskId).toBeDefined();

    const { rule: webhookWakeRule } = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Wake & Webhook on Subtasks Done',
      triggerEvent: 'task.subtasks_all_done',
      actions: [
        { type: 'emit_webhook', url: 'https://hooks.example.com/ludy-projects' },
        { type: 'wake_mcp_agent', grantId: null },
      ],
    });

    const sysActor = { type: 'system' as const, component: 'projects.automations' };
    const dispatchRes = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: parentTask,
        triggerEventId: randomUUID(),
        triggerEvent: 'task.subtasks_all_done',
        depth: 0,
      },
      { actor: sysActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatchRes.pendingWebhooks).toHaveLength(1);
    expect(dispatchRes.pendingWakes).toHaveLength(1);

    // Queue R2 webhook & wake through outbox relay commands.
    await workerRt.execute(
      'projects.automation.queue_webhook',
      dispatchRes.pendingWebhooks[0]!,
      { actor: { type: 'system', component: 'projects.automations.worker' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const wakeOut = dispatchRes.pendingWakes[0]!;
    await workerRt.execute(
      'projects.automation.queue_wake',
      wakeOut,
      { actor: { type: 'system', component: 'projects.automations.worker' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    let wakeEventId = '';
    await withAdmin(async (c) => {
      const obRows = await c.query<{ id: string; type: string; payload: unknown }>(
        `SELECT id, type, payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type IN ('projects.automation.webhook_requested', 'projects.automation.wake_requested')`,
        [org.orgId],
      );
      expect(obRows.rows.map((r) => r.type)).toEqual(
        expect.arrayContaining(['projects.automation.webhook_requested', 'projects.automation.wake_requested']),
      );
      const wakeOb = obRows.rows.find((r) => r.type === 'projects.automation.wake_requested')!;
      wakeEventId = wakeOb.id;
      const wakeObStr = JSON.stringify(wakeOb.payload);
      expect(wakeObStr).not.toContain('Sensitive Task Title');
      expect(wakeObStr).not.toContain('Confidential Secret Name');
    });

    // projects_targets resolves ONLY the company grant and never the member grant.
    const wakeActor = { type: 'system' as const, component: 'projects.automations.wake' };
    const targets = await workerRt.execute<McpWakeProjectsTargets | null>(
      'kernel.mcp.wake.projects_targets',
      { eventId: wakeEventId, now: new Date().toISOString() },
      { actor: wakeActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(targets?.dropped).toBe(false);
    expect(targets?.grants).toEqual([companyGrantId]);
    expect(targets?.grants).not.toContain(memberGrantId);
    expect(targets?.ruleId).toBe(webhookWakeRule.id);

    const deliveryId = randomUUID();
    const validBody = {
      id: deliveryId,
      type: PROJECTS_AUTOMATION_WAKE_TYPE,
      created_at: new Date().toISOString(),
      org: org.orgId,
      grant: companyGrantId,
      data: {
        project_id: projectId,
        task_id: parentTask,
        rule_id: webhookWakeRule.id,
        trigger_event: 'task.subtasks_all_done',
        priority: 'high',
        triggered_at: targets!.triggeredAt,
      },
    };
    const enqueued = await workerRt.execute<{ stored: boolean }>(
      'kernel.mcp.wake.enqueue',
      { id: deliveryId, grantId: companyGrantId, type: PROJECTS_AUTOMATION_WAKE_TYPE, body: validBody },
      { actor: wakeActor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(enqueued.stored).toBe(true);

    // Member grant refused by mcp_wake_enqueue; body containing extra text key also refused.
    await expect(
      workerRt.execute(
        'kernel.mcp.wake.enqueue',
        {
          id: randomUUID(),
          grantId: memberGrantId,
          type: PROJECTS_AUTOMATION_WAKE_TYPE,
          body: { ...validBody, grant: memberGrantId },
        },
        { actor: wakeActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    await expect(
      workerRt.execute(
        'kernel.mcp.wake.enqueue',
        {
          id: randomUUID(),
          grantId: companyGrantId,
          type: PROJECTS_AUTOMATION_WAKE_TYPE,
          body: {
            ...validBody,
            id: randomUUID(),
            data: { ...validBody.data, title: 'Leaked Title' },
          },
        },
        { actor: wakeActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();
  });

  it('handles human proposal queue approvals/rejections, #2604 private isolation, PDPL find/erase, export, and org_purge', async () => {
    const owner = await newPerson('prop-owner');
    const outsider = await newPerson('prop-outsider');
    const org = await createOrg(rt, asUser(owner.userId), 'Proposals & PDPL Org');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Private Proposal Project',
      visibility: 'private',
    });

    // Non-project member blocked by #2604 private project isolation on all automation reads.
    for (const q of [
      { name: 'projects.automation.rule.list', input: { projectId } },
      { name: 'projects.automation.runs.list', input: { projectId } },
      { name: 'projects.automation.proposal.list', input: { projectId } },
      { name: 'projects.automation.draft_source', input: { projectId } },
      { name: 'projects.automation.vy_suggest_source', input: { projectId, actionType: 'triage_suggest' } },
    ]) {
      await expect(query(outsider.userId, org.orgId, q.name, q.input)).rejects.toThrow();
    }

    const { taskId: targetTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Release Preparation',
      assigneePositionId: null,
    });
    const { taskId: bulkTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Secondary Task',
      assigneePositionId: null,
    });

    // Portal link + seeded feedback for release notes & reply approval paths.
    const createdPortal = await exec<ProjectPortalLinkMutateResult>(owner.userId, org.orgId, 'projects.portal.link.create', {
      projectId,
      label: 'Client Signoff',
      expiresInDays: 14,
      tokenHash: sha256Hex('secret-auto-portal-token'),
    });
    const feedbackId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_feedback (org_id, id, portal_link_id, project_id, verdict, author_name, body)
         VALUES ($1, $2, $3, $4, 'comment', 'Client Reviewer', 'Please share release schedule')`,
        [org.orgId, feedbackId, createdPortal.link.id, projectId],
      );
    });

    // Create + approve draft_subtasks proposal.
    const { proposal: pSub } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'draft_subtasks',
        title: 'Vy Drafted Subtasks for bob@pdpl.test',
        reason: 'Suggested by @Vy for bob@pdpl.test',
        payload: { taskId: targetTask, subtaskTitles: ['Write Changelog', 'Notify Customer'] },
      },
    );
    expect(pSub.tainted).toBe(true);
    expect(pSub.status).toBe('pending');

    const subApprove = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      { projectId, proposalId: pSub.id, decisionNote: 'Approved by bob@pdpl.test' },
    );
    expect(subApprove.proposal.status).toBe('approved');
    expect(subApprove.appliedCount).toBe(2);

    // Duplicate approve returns PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pSub.id }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED', status: 409 });

    // Create + approve triage_suggest, change_committed_due_date, bulk_edit, and send_portal_reply.
    const { proposal: pTriage } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'triage_suggest',
        title: 'Triage Priority',
        payload: { taskId: targetTask, priority: 'high', issueType: 'bug' },
      },
    );
    await exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pTriage.id });

    const { proposal: pDue } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'change_committed_due_date',
        payload: { taskId: targetTask, due: '2027-07-01T10:00:00Z' },
      },
    );
    await exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pDue.id });

    const { proposal: pBulk } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        actionType: 'bulk_edit',
        payload: { taskIds: [bulkTask], priority: 'urgent' },
      },
    );
    await exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pBulk.id });

    const { proposal: pPortal } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        actionType: 'send_portal_reply',
        payload: { feedbackId, replyBody: 'Release goes live Friday 10:00.' },
      },
    );
    await exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pPortal.id });

    // draft_release_notes resolves active project portal link and creates a real portal_update draft;
    // summarize_thread writes a real ludy_kernel.task_comment; unhydrated or empty payloads fail closed.
    const { proposal: pRel } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        actionType: 'draft_release_notes',
        title: 'v1.4 Release Notes',
        payload: { title: 'v1.4 Release Notes', bodyMd: '## Highlights\n- Faster sprints' },
      },
    );
    const relApprove = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      { projectId, proposalId: pRel.id },
    );
    expect(relApprove.proposal.status).toBe('approved');
    expect(relApprove.appliedCount).toBe(1);

    const { proposal: pSum } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'summarize_thread',
        title: 'Summary Comment',
        payload: { summaryText: 'Approved thread summary on API cutover' },
      },
    );
    const sumApprove = await exec<ProjectAutomationProposalApproveResult>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.approve',
      { projectId, proposalId: pSum.id },
    );
    expect(sumApprove.proposal.status).toBe('approved');
    expect(sumApprove.appliedCount).toBe(1);

    await withAdmin(async (c) => {
      const puRow = await c.query<{ status: string; ai_assisted: boolean; title: string }>(
        `SELECT status, ai_assisted, title FROM ludy_projects.portal_update WHERE org_id = $1 AND portal_link_id = $2`,
        [org.orgId, createdPortal.link.id],
      );
      expect(puRow.rows[0]?.status).toBe('draft');
      expect(puRow.rows[0]?.ai_assisted).toBe(true);
      expect(puRow.rows[0]?.title).toBe('v1.4 Release Notes');

      const cRow = await c.query<{ body: string }>(
        `SELECT body FROM ludy_kernel.task_comment WHERE org_id = $1 AND task_id = $2`,
        [org.orgId, targetTask],
      );
      expect(cRow.rows.map((r) => r.body)).toContain('Approved thread summary on API cutover');
    });

    const { proposal: pUnhydrated } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'draft_release_notes',
        payload: { needsVyGeneration: true, taskId: targetTask },
      },
    );
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pUnhydrated.id }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_INVALID_PROPOSAL', status: 422 });

    const { proposal: pEmptySum } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'summarize_thread',
        payload: {},
      },
    );
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.proposal.approve', { projectId, proposalId: pEmptySum.id }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_INVALID_PROPOSAL', status: 422 });

    // Create + reject proposal.
    const { proposal: pRej } = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.create',
      {
        projectId,
        taskId: targetTask,
        actionType: 'summarize_thread',
        title: 'Thread Summary',
        payload: { summaryText: 'Decision needed on API cutover' },
      },
    );
    const rejRes = await exec<{ proposal: ProjectAutomationProposalView }>(
      owner.userId,
      org.orgId,
      'projects.automation.proposal.reject',
      { projectId, proposalId: pRej.id, decisionNote: 'Not needed right now' },
    );
    expect(rejRes.proposal.status).toBe('rejected');

    // Create a rule containing PII for PDPL find/erase + export snapshot + org_purge verification.
    const { rule: piiRule } = await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Escalate for bob@pdpl.test',
      description: 'Notify bob@pdpl.test on completion',
      triggerEvent: 'task.created',
      actions: [{ type: 'set_priority', priority: 'low' }],
    });

    // Verify AI-off gate reads module kill switch cleanly.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'projects', $2)`,
        [org.orgId, owner.userId],
      );
    });
    const draftSrc = await query<{ aiStopped: boolean }>(owner.userId, org.orgId, 'projects.automation.draft_source', { projectId });
    expect(draftSrc.aiStopped).toBe(true);

    // Export covers project_automation_rule & project_automation_proposal.
    const ruleLines: string[] = [];
    const propLines: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_automation_rule' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        ruleLines.push(...(batch as ExportBatch).lines);
      },
    );
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_automation_proposal' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        propLines.push(...(batch as ExportBatch).lines);
      },
    );
    expect(ruleLines.join('\n')).toContain(piiRule.id);
    expect(propLines.join('\n')).toContain(pSub.id);

    // PDPL find discovers rule name/description + proposal title/reason/decision_note.
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'bob@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_automation_rule.name',
        'ludy_projects.project_automation_rule.description',
        'ludy_projects.project_automation_proposal.title',
        'ludy_projects.project_automation_proposal.reason',
        'ludy_projects.project_automation_proposal.decision_note',
      ]),
    );

    // PDPL erase redacts all automation rule & proposal PII matches cleanly.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'bob@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const rRow = await c.query<{ name: string; description: string }>(
        `SELECT name, description FROM ludy_projects.project_automation_rule WHERE org_id = $1 AND id = $2`,
        [org.orgId, piiRule.id],
      );
      expect(rRow.rows[0]?.name).not.toContain('bob@pdpl.test');
      expect(rRow.rows[0]?.description).not.toContain('bob@pdpl.test');

      const pRow = await c.query<{ title: string; reason: string; decision_note: string }>(
        `SELECT title, reason, decision_note FROM ludy_projects.project_automation_proposal WHERE org_id = $1 AND id = $2`,
        [org.orgId, pSub.id],
      );
      expect(pRow.rows[0]?.title).not.toContain('bob@pdpl.test');
      expect(pRow.rows[0]?.reason).not.toContain('bob@pdpl.test');
      expect(pRow.rows[0]?.decision_note).not.toContain('bob@pdpl.test');
    });

    // org_purge cleanly removes proposal -> run -> rule -> project_task -> project.
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [org.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [org.orgId, new Date(Date.now() - 40 * dayMs), owner.userId, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
    });

    const purgeRes = await workerRt.execute<{ outcome: string }>(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'operator' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(purgeRes.outcome).toBe('ok');

    await withAdmin(async (c) => {
      const ruleCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_automation_rule WHERE org_id = $1`,
        [org.orgId],
      );
      const propCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_automation_proposal WHERE org_id = $1`,
        [org.orgId],
      );
      const runCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_automation_run WHERE org_id = $1`,
        [org.orgId],
      );
      expect(ruleCnt.rows[0]?.n).toBe(0);
      expect(propCnt.rows[0]?.n).toBe(0);
      expect(runCnt.rows[0]?.n).toBe(0);
    });
  });
});
