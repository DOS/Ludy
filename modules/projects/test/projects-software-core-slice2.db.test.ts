// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 11 Slice 2 (#6340, parent #6290, ADR-0064):
//   1) Real 1-level sub-issues on ludy_projects.project_task.parent_project_task_id (ZERO DDL on ludy_kernel.task)
//   2) Depth cap (SUB_ISSUE_DEPTH_EXCEEDED, PARENT_HAS_SUB_ISSUES, self-parent), max 100/parent, ON DELETE SET NULL
//   3) Issue templates CRUD, RBAC, cap (20/project), duplicate check, AFTER DELETE trigger pruning deleted labels, task create prefill
//   4) #2604 Private project isolation, cross-org isolation, le_scope-filtered sub-issue rollups, TASK_CHECKED_OUT guard
//   5) #2603 Client Portal non-leakage on allowlisted parent task, Offboarding export, PDPL find+erase, ludy_kernel.org_purge blob collection
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_ISSUE_TEMPLATES_MAX,
  PROJECT_TASK_ATTACHMENTS_MAX,
  PROJECT_TASK_SUB_ISSUES_MAX,
  type ProjectBoard,
  type ProjectIssueTemplateDeleteResult,
  type ProjectIssueTemplateMutateResult,
  type ProjectIssueTemplatesListResult,
  type ProjectLabelMutateResult,
  type ProjectTaskAttachmentDeleteResult,
  type ProjectTaskAttachmentListResult,
  type ProjectTaskCreateSubIssueResult,
  type ProjectTaskListSubIssuesResult,
  type ProjectTaskSetParentResult,
} from '@ludy/kernel-contract';
import { defineCommand, Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Software Core Slice 2 (#6340, ADR-0064)', () => {
  const dbName = `ludy_test_proj_sw_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-sw-s2.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-sw-s2-app-pw', ludy_worker: 'proj-sw-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-sw-s2-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-sw-s2-worker-pw';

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
      handler: async (ctx, input): Promise<{ outcome: string; blobKeys: string[] }> => {
        const { rows } = await sql<{ outcome: string; blob_keys: string[] | null }>`
          SELECT outcome, blob_keys FROM ludy_kernel.org_purge(${input.minDays}::int)`.execute(ctx.trx);
        return { outcome: rows[0]?.outcome ?? '', blobKeys: rows[0]?.blob_keys ?? [] };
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

  it('enforces 1-level sub-issues, zero DDL on ludy_kernel.task, SQL depth triggers, cap, and ON DELETE SET NULL', async () => {
    const owner = await newPerson('s2-sub-owner');
    const member = await newPerson('s2-sub-member');
    const viewer = await newPerson('s2-sub-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Sub-issues Org');

    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', { name: 'Core' });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Other',
    });

    const { taskId: parentTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Parent Epic Task',
      assigneePositionId: null,
    });
    const { taskId: topSiblingId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Top-level Sibling',
      assigneePositionId: null,
    });
    const { taskId: otherProjectTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId: otherProjectId,
      title: 'Cross-project Task',
      assigneePositionId: null,
    });

    // Zero new columns added on ludy_kernel.task by Wave 11 Slice 2
    await withAdmin(async (c) => {
      const { rows: cols } = await c.query<{ attname: string }>(
        `SELECT a.attname FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class tbl ON tbl.oid = a.attrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
          WHERE ns.nspname = 'ludy_kernel' AND tbl.relname = 'task' AND a.attname = 'parent_project_task_id' AND NOT a.attisdropped`,
      );
      expect(cols).toEqual([]);
    });

    // Viewer blocked from writing sub-issues
    await expect(
      exec(viewer.userId, org.orgId, 'projects.task.create_sub_issue', {
        projectId,
        parentTaskId,
        title: 'Viewer Denied',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Create two sub-issues (one todo, one done)
    const sub1 = await exec<ProjectTaskCreateSubIssueResult>(member.userId, org.orgId, 'projects.task.create_sub_issue', {
      projectId,
      parentTaskId,
      title: 'Sub-issue 1',
      priority: 'high',
      issueType: 'bug',
      status: 'done',
    });
    const sub2 = await exec<ProjectTaskCreateSubIssueResult>(member.userId, org.orgId, 'projects.task.create_sub_issue', {
      projectId,
      parentTaskId,
      title: 'Sub-issue 2',
    });

    const board = await query<ProjectBoard>(viewer.userId, org.orgId, 'projects.board', { projectId });
    const parentCard = board.tasks.find((t) => t.id === parentTaskId);
    const sub1Card = board.tasks.find((t) => t.id === sub1.taskId);
    expect(parentCard).toMatchObject({
      parentProjectTaskId: null,
      parentTaskId: null,
      subIssueCount: 2,
      subIssueDoneCount: 1,
    });
    expect(sub1Card).toMatchObject({
      parentProjectTaskId: sub1.parentProjectTaskId,
      parentTaskId,
      subIssueCount: 0,
      subIssueDoneCount: 0,
    });

    const listed = await query<ProjectTaskListSubIssuesResult>(viewer.userId, org.orgId, 'projects.task.list_sub_issues', {
      projectId,
      taskId: parentTaskId,
    });
    expect(listed.subIssueCount).toBe(2);
    expect(listed.subIssueDoneCount).toBe(1);
    expect(listed.subIssues.map((s) => s.taskId)).toEqual([sub1.taskId, sub2.taskId]);

    const childListed = await query<ProjectTaskListSubIssuesResult>(viewer.userId, org.orgId, 'projects.task.list_sub_issues', {
      projectId,
      taskId: sub1.taskId,
    });
    expect(childListed.parent).toMatchObject({ taskId: parentTaskId, title: 'Parent Epic Task' });

    // 1-level cap refusals: grandchild, parent-with-children, self-parent, cross-project
    await expect(
      exec(member.userId, org.orgId, 'projects.task.create_sub_issue', {
        projectId,
        parentTaskId: sub1.taskId,
        title: 'Grandchild Refused',
      }),
    ).rejects.toMatchObject({ code: 'SUB_ISSUE_DEPTH_EXCEEDED', status: 422 });

    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_parent', {
        projectId,
        taskId: parentTaskId,
        parentTaskId: topSiblingId,
      }),
    ).rejects.toMatchObject({ code: 'PARENT_HAS_SUB_ISSUES', status: 422 });

    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_parent', {
        projectId,
        taskId: topSiblingId,
        parentTaskId: sub2.taskId,
      }),
    ).rejects.toMatchObject({ code: 'SUB_ISSUE_DEPTH_EXCEEDED', status: 422 });

    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_parent', {
        projectId,
        taskId: topSiblingId,
        parentTaskId: topSiblingId,
      }),
    ).rejects.toMatchObject({ code: 'SUB_ISSUE_SELF_PARENT', status: 422 });

    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_parent', {
        projectId,
        taskId: topSiblingId,
        parentTaskId: otherProjectTaskId,
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // SQL trigger directly rejects depth-2 on project_task even outside Runtime.execute()
    await withAdmin(async (c) => {
      const topSiblingRow = await c.query<{ id: string }>(
        `SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
        [org.orgId, projectId, topSiblingId],
      );
      const topSiblingProjectTaskId = topSiblingRow.rows[0]!.id;
      await expect(
        c.query(
          `UPDATE ludy_projects.project_task SET parent_project_task_id = $1 WHERE org_id = $2 AND project_id = $3 AND id = $4`,
          [topSiblingProjectTaskId, org.orgId, projectId, sub1.parentProjectTaskId],
        ),
      ).rejects.toThrow(/PARENT_HAS_SUB_ISSUES/);

      const extraTaskId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type) VALUES ($1, $2, 'SQL Depth Check', 'human', 'user')`,
        [org.orgId, extraTaskId],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, parent_project_task_id) VALUES ($1, $2, $3, $4)`,
          [org.orgId, projectId, extraTaskId, sub2.projectTaskId],
        ),
      ).rejects.toThrow(/SUB_ISSUE_DEPTH_EXCEEDED/);
      await c.query(`DELETE FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`, [org.orgId, extraTaskId]);
    });

    // Attach & detach topSiblingId
    const attachedSibling = await exec<ProjectTaskSetParentResult>(member.userId, org.orgId, 'projects.task.set_parent', {
      projectId,
      taskId: topSiblingId,
      parentTaskId,
    });
    expect(attachedSibling.parentTaskId).toBe(parentTaskId);
    const detachedSibling = await exec<ProjectTaskSetParentResult>(member.userId, org.orgId, 'projects.task.set_parent', {
      projectId,
      taskId: topSiblingId,
      parentTaskId: null,
    });
    expect(detachedSibling.parentTaskId).toBeNull();
    expect(detachedSibling.parentProjectTaskId).toBeNull();

    // TASK_CHECKED_OUT guard
    const { positionId, runId } = await seedAgentAndRun(org.orgId, owner.userId);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task SET assignee_position_id = $1, checkout_run_id = $2, lock_expires_at = now() + interval '5 minutes' WHERE org_id = $3 AND id = $4`,
        [positionId, runId, org.orgId, topSiblingId],
      );
    });
    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_parent', {
        projectId,
        taskId: topSiblingId,
        parentTaskId,
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT', status: 409 });

    // Max 100 sub-issues per parent cap
    await withAdmin(async (c) => {
      const bulkTaskIds: string[] = [];
      for (let i = 0; i < PROJECT_TASK_SUB_ISSUES_MAX - 2; i += 1) {
        bulkTaskIds.push(randomUUID());
      }
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type)
         SELECT $1::uuid, u, 'Bulk Sub', 'human', 'user' FROM unnest($2::uuid[]) AS u`,
        [org.orgId, bulkTaskIds],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, parent_project_task_id)
         SELECT $1::uuid, $2::uuid, u, $3::uuid FROM unnest($4::uuid[]) AS u`,
        [org.orgId, projectId, sub1.parentProjectTaskId, bulkTaskIds],
      );
    });
    await expect(
      exec(member.userId, org.orgId, 'projects.task.create_sub_issue', {
        projectId,
        parentTaskId,
        title: '101st Refused',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_TASK_SUB_ISSUES_MAX', status: 422 });

    // ON DELETE SET NULL when removing parentTaskId from project leaves sub-issues top-level
    await exec(owner.userId, org.orgId, 'projects.task.remove', { projectId, taskId: parentTaskId });
    const afterParentRemoved = await query<ProjectTaskListSubIssuesResult>(viewer.userId, org.orgId, 'projects.task.list_sub_issues', {
      projectId,
      taskId: sub1.taskId,
    });
    expect(afterParentRemoved.parent).toBeNull();
  });

  it('manages issue templates (RBAC, cap 20, duplicate check, label prune trigger, task.create prefill)', async () => {
    const owner = await newPerson('s2-tpl-owner');
    const member = await newPerson('s2-tpl-member');
    const viewer = await newPerson('s2-tpl-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Templates Org');

    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', { name: 'App' });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Other App',
    });

    const lblBug = await exec<ProjectLabelMutateResult>(member.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'bug',
      colorToken: 'destructive',
    });
    const lblApi = await exec<ProjectLabelMutateResult>(member.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'api',
      colorToken: 'label-blue',
    });
    const lblOther = await exec<ProjectLabelMutateResult>(member.userId, org.orgId, 'projects.label.create', {
      projectId: otherProjectId,
      name: 'foreign',
      colorToken: 'neutral',
    });

    // Plain member & viewer refused on template create/update/delete; project owner succeeds
    await expect(
      exec(member.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: 'MemberDenied',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      exec(viewer.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: 'ViewerDenied',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-project label refused
    await expect(
      exec(owner.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: 'BadLabel',
        defaultLabelIds: [lblOther.label.id],
      }),
    ).rejects.toMatchObject({ code: 'LABEL_NOT_FOUND', status: 404 });

    const created = await exec<ProjectIssueTemplateMutateResult>(owner.userId, org.orgId, 'projects.issue_template.create', {
      projectId,
      name: 'Bug Report',
      issueType: 'bug',
      defaultPriority: 'urgent',
      defaultLabelIds: [lblBug.label.id, lblApi.label.id],
      titlePrefix: '[Bug]',
      bodyTemplate: 'Steps to reproduce:\n1. ',
    });
    expect(created.template.defaultLabelIds).toEqual([lblBug.label.id, lblApi.label.id]);

    // Case-insensitive duplicate rejected 409
    await expect(
      exec(owner.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: 'bug report',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ISSUE_TEMPLATE_DUPLICATE', status: 409 });

    // Update template + check member cannot update
    await expect(
      exec(member.userId, org.orgId, 'projects.issue_template.update', {
        projectId,
        templateId: created.template.id,
        name: 'Hijack',
      }),
    ).rejects.toMatchObject({ status: 403 });
    const updated = await exec<ProjectIssueTemplateMutateResult>(owner.userId, org.orgId, 'projects.issue_template.update', {
      projectId,
      templateId: created.template.id,
      defaultPriority: 'high',
    });
    expect(updated.template.defaultPriority).toBe('high');

    // AFTER DELETE trigger on project_label prunes lblBug even when deleted by plain member
    await exec(member.userId, org.orgId, 'projects.label.delete', {
      projectId,
      labelId: lblBug.label.id,
    });
    const afterLabelDelete = await query<ProjectIssueTemplatesListResult>(viewer.userId, org.orgId, 'projects.issue_template.list', {
      projectId,
    });
    expect(afterLabelDelete.templates[0]?.defaultLabelIds).toEqual([lblApi.label.id]);

    // Task creation with templateId applies defaults only when omitted, preserves explicit overrides
    const { taskId: fromTplTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: '[Bug] Login error',
      assigneePositionId: null,
      templateId: created.template.id,
    });
    const { taskId: overrideTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: '[Bug] Override priority',
      assigneePositionId: null,
      templateId: created.template.id,
      priority: 'low',
      labelIds: [],
      description: 'Custom body',
    });
    await expect(
      exec(member.userId, org.orgId, 'projects.task.create', {
        projectId: otherProjectId,
        title: 'Cross project template denied',
        assigneePositionId: null,
        templateId: created.template.id,
      }),
    ).rejects.toMatchObject({ code: 'ISSUE_TEMPLATE_NOT_FOUND', status: 404 });

    const board = await query<ProjectBoard>(viewer.userId, org.orgId, 'projects.board', { projectId });
    expect(board.tasks.find((t) => t.id === fromTplTaskId)).toMatchObject({
      priority: 'high',
      issueType: 'bug',
      description: 'Steps to reproduce:\n1. ',
      labels: [expect.objectContaining({ id: lblApi.label.id })],
    });
    expect(board.tasks.find((t) => t.id === overrideTaskId)).toMatchObject({
      priority: 'low',
      issueType: 'bug',
      description: 'Custom body',
      labels: [],
    });

    // Enforce max 20 issue templates per project
    for (let i = 2; i <= PROJECT_ISSUE_TEMPLATES_MAX; i += 1) {
      await exec(owner.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: `Template ${i}`,
      });
    }
    await expect(
      exec(owner.userId, org.orgId, 'projects.issue_template.create', {
        projectId,
        name: 'Template 21',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ISSUE_TEMPLATES_MAX', status: 422 });

    const del = await exec<ProjectIssueTemplateDeleteResult>(owner.userId, org.orgId, 'projects.issue_template.delete', {
      projectId,
      templateId: created.template.id,
    });
    expect(del.deleted).toBe(true);
  });

  it('enforces #2604 private project, le_scope, attachment caps, #2603 portal non-leakage, export, PDPL, and org_purge', async () => {
    const owner = await newPerson('s2-sec-owner');
    const entityMember = await newPerson('s2-sec-le');
    const uninvitedMember = await newPerson('s2-sec-outsider');
    const otherOwner = await newPerson('s2-other-owner');

    const org = await createOrg(rt, asUser(owner.userId), 'Compliance Org');
    const otherOrg = await createOrg(rt, asUser(otherOwner.userId), 'Separate Org');
    await inviteAndAccept(owner.userId, org.orgId, entityMember.email, entityMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, uninvitedMember.email, uninvitedMember.userId, 'member');

    let branchEntityId = '';
    let branchEntityBId = '';
    let parentTaskId = '';
    let subATaskId = '';
    let subBTaskId = '';
    await withAdmin(async (c) => {
      const { rows: leARows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh A', 'branch', $2) RETURNING id`,
        [org.orgId, owner.userId],
      );
      branchEntityId = leARows[0]!.id;
      const { rows: leBRows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
        [org.orgId, owner.userId],
      );
      branchEntityBId = leBRows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, entityMember.userId, branchEntityId, owner.userId],
      );
      parentTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Parent Task alice@example.com', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, branchEntityId],
        )
      ).rows[0]!.id;
      subATaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Entity A Sub-issue', 'human', 'user', $2, 'done') RETURNING id`,
          [org.orgId, branchEntityId],
        )
      ).rows[0]!.id;
      subBTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Entity B Sub-issue', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, branchEntityBId],
        )
      ).rows[0]!.id;
    });

    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Shared Org Project',
    });
    const { projectId: privProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret Private Project',
      visibility: 'private',
    });

    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: orgProjId, taskId: parentTaskId });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: orgProjId, taskId: subATaskId });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: orgProjId, taskId: subBTaskId });
    const subA = await exec<ProjectTaskSetParentResult>(owner.userId, org.orgId, 'projects.task.set_parent', {
      projectId: orgProjId,
      taskId: subATaskId,
      parentTaskId,
    });
    const subB = await exec<ProjectTaskSetParentResult>(owner.userId, org.orgId, 'projects.task.set_parent', {
      projectId: orgProjId,
      taskId: subBTaskId,
      parentTaskId,
    });

    // le_scope-filtered sub-issue counts on board and list_sub_issues
    const leBoard = await query<ProjectBoard>(entityMember.userId, org.orgId, 'projects.board', { projectId: orgProjId });
    expect(leBoard.tasks.find((t) => t.id === parentTaskId)).toMatchObject({ subIssueCount: 1, subIssueDoneCount: 1 });
    const ownerBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: orgProjId });
    const ownerParentCard = ownerBoard.tasks.find((t) => t.id === parentTaskId)!;
    expect(ownerParentCard).toMatchObject({ subIssueCount: 2, subIssueDoneCount: 1 });

    // Create template and attachment referencing alice@sw2.test + attachment on subB (default entity)
    const tpl1 = await exec<ProjectIssueTemplateMutateResult>(owner.userId, org.orgId, 'projects.issue_template.create', {
      projectId: orgProjId,
      name: 'Hỗ trợ alice@example.com',
      titlePrefix: 'KH alice@example.com',
      bodyTemplate: 'Liên hệ alice@example.com để xác nhận',
    });
    const tplSame = await exec<ProjectIssueTemplateMutateResult>(owner.userId, org.orgId, 'projects.issue_template.create', {
      projectId: orgProjId,
      name: 'Hỗ trợ [đã xóa]',
    });

    const attId1 = randomUUID();
    await exec(owner.userId, org.orgId, 'projects.task.attachment.create', {
      attachmentId: attId1,
      projectId: orgProjId,
      projectTaskId: ownerParentCard.projectTaskId,
      filename: 'ho-so alice@example.com v1.pdf',
      contentType: 'application/pdf',
      sizeBytes: 512,
      sha256: 'a'.repeat(64),
      storageKey: `projects/${org.orgId}/${attId1}`,
    });
    const attSubBId = randomUUID();
    await exec(owner.userId, org.orgId, 'projects.task.attachment.create', {
      attachmentId: attSubBId,
      projectId: orgProjId,
      projectTaskId: subB.projectTaskId,
      filename: 'entity-b-secret.pdf',
      contentType: 'application/pdf',
      sizeBytes: 512,
      sha256: 'b'.repeat(64),
      storageKey: `projects/${org.orgId}/${attSubBId}`,
    });

    // le_scope-excluded member cannot list/download/delete entity B attachment
    await expect(
      query(entityMember.userId, org.orgId, 'projects.task.attachment.list', { projectId: orgProjId, taskId: subB.taskId }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });
    await expect(
      query(entityMember.userId, org.orgId, 'projects.task.attachment.download_meta', { attachmentId: attSubBId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ATTACHMENT_NOT_FOUND', status: 404 });

    // Private project isolation & agent refusal
    await exec(owner.userId, org.orgId, 'projects.issue_template.create', {
      projectId: privProjId,
      name: 'Private Template',
    });
    await expect(query(uninvitedMember.userId, org.orgId, 'projects.issue_template.list', { projectId: privProjId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      status: 404,
    });
    await expect(query(otherOwner.userId, otherOrg.orgId, 'projects.issue_template.list', { projectId: orgProjId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      status: 404,
    });

    const { actor: agentActor } = await seedAgentAndRun(org.orgId, owner.userId);
    await expect(rt.query('projects.issue_template.list', { projectId: orgProjId }, { actor: agentActor, orgId: org.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Attachment cap 20 on subA.projectTaskId
    for (let i = 0; i < PROJECT_TASK_ATTACHMENTS_MAX; i += 1) {
      const aid = randomUUID();
      await exec(owner.userId, org.orgId, 'projects.task.attachment.create', {
        attachmentId: aid,
        projectId: orgProjId,
        projectTaskId: subA.projectTaskId,
        filename: `file-${i}.txt`,
        contentType: 'text/plain',
        sizeBytes: 64,
        sha256: 'c'.repeat(64),
        storageKey: `projects/${org.orgId}/${aid}`,
      });
    }
    const extraAttId = randomUUID();
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.attachment.create', {
        attachmentId: extraAttId,
        projectId: orgProjId,
        projectTaskId: subA.projectTaskId,
        filename: 'file-21.txt',
        contentType: 'text/plain',
        sizeBytes: 64,
        sha256: 'c'.repeat(64),
        storageKey: `projects/${org.orgId}/${extraAttId}`,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_TASK_ATTACHMENTS_MAX', status: 422 });

    // #2603 Client Portal allowlisting parentTaskId NEVER exposes sub-issues, templates, or attachments
    const rawPortalToken = 'portal-slice2-nonleak-token-0123456789';
    const tokenHash = createHash('sha256').update(rawPortalToken).digest('hex');
    await withAdmin(async (c) => {
      const linkRow = await c.query<{ id: string }>(
        `INSERT INTO ludy_projects.portal_link (org_id, project_id, label, token_hash, allow_client_feedback, show_due_date, expires_at, created_by)
         VALUES ($1, $2, 'Portal Check S2', $3, false, false, now() + interval '7 days', $4) RETURNING id`,
        [org.orgId, orgProjId, tokenHash, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, client_title, sort_order, added_by)
         VALUES ($1, $2, $3, $4, 'Client Parent Only', 1, $5)`,
        [org.orgId, linkRow.rows[0]!.id, orgProjId, parentTaskId, owner.userId],
      );
    });
    const appClient = await appPool!.connect();
    try {
      const viewRes = await appClient.query<{ page: { tasks?: Array<Record<string, unknown>> } }>(
        `SELECT page FROM ludy_projects.portal_link_view($1)`,
        [tokenHash],
      );
      const tasks = viewRes.rows[0]?.page.tasks ?? [];
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).not.toHaveProperty('subIssueCount');
      expect(tasks[0]).not.toHaveProperty('attachmentCount');
      expect(tasks[0]).not.toHaveProperty('parentProjectTaskId');
    } finally {
      appClient.release();
    }

    // Offboarding export includes projects.project_issue_template and projects.task_attachment
    const exportedLines: string[] = [];
    for (const exportTable of ['projects.project_issue_template', 'projects.task_attachment']) {
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table: exportTable },
        { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
        async (batch) => {
          exportedLines.push(...(batch as ExportBatch).lines);
        },
      );
    }
    const exportedJson = exportedLines.join('\n');
    expect(exportedJson).toContain(tpl1.template.id);
    expect(exportedJson).toContain('ho-so alice@example.com v1.pdf');

    // PDPL find & erase: redacts project_issue_template with collision-safe name + deletes task_attachment (enqueuing cleanup)
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'alice@example.com' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_issue_template.name',
        'ludy_projects.project_issue_template.title_prefix',
        'ludy_projects.project_issue_template.body_template',
        'ludy_projects.task_attachment.filename',
      ]),
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'alice@example.com' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    await withAdmin(async (c) => {
      const tplRow = await c.query<{ name: string; title_prefix: string | null; body_template: string | null }>(
        `SELECT name, title_prefix, body_template FROM ludy_projects.project_issue_template WHERE org_id = $1 AND id = $2`,
        [org.orgId, tpl1.template.id],
      );
      expect(tplRow.rows[0]?.name).toBe(`Hỗ trợ [đã xóa] ${tpl1.template.id.slice(-8)}`);
      expect(tplRow.rows[0]?.title_prefix).not.toContain('alice@example.com');
      expect(tplRow.rows[0]?.body_template).not.toContain('alice@example.com');
      const keptTplSame = await c.query<{ name: string }>(
        `SELECT name FROM ludy_projects.project_issue_template WHERE org_id = $1 AND id = $2`,
        [org.orgId, tplSame.template.id],
      );
      expect(keptTplSame.rows[0]?.name).toBe('Hỗ trợ [đã xóa]');

      const attAfterErase = await c.query(`SELECT id FROM ludy_projects.task_attachment WHERE org_id = $1 AND id = $2`, [org.orgId, attId1]);
      expect(attAfterErase.rowCount).toBe(0);
      const cleanupQueued = await c.query<{ storage_key: string }>(
        `SELECT storage_key FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1 AND storage_key = $2`,
        [org.orgId, `projects/${org.orgId}/${attId1}`],
      );
      expect(cleanupQueued.rowCount).toBe(1);
    });

    // Listing attachments on subA & deleting one cleanly updates list and enqueues cleanup
    const subAttList = await query<ProjectTaskAttachmentListResult>(owner.userId, org.orgId, 'projects.task.attachment.list', {
      projectId: orgProjId,
      taskId: subA.taskId,
    });
    expect(subAttList.attachments).toHaveLength(PROJECT_TASK_ATTACHMENTS_MAX);
    const delAtt = await exec<ProjectTaskAttachmentDeleteResult>(owner.userId, org.orgId, 'projects.task.attachment.delete', {
      projectId: orgProjId,
      attachmentId: subAttList.attachments[0]!.id,
    });
    expect(delAtt.deleted).toBe(true);

    // ludy_kernel.org_purge collects both active task_attachment and queued task_attachment_blob_cleanup keys and removes all Slice 2 rows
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

    const purgeRes = await workerRt.execute<{ outcome: string; blobKeys: string[] }>(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'operator' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(purgeRes.outcome).toBe('ok');
    expect(purgeRes.blobKeys).toContain(`projects/${org.orgId}/${attId1}`);
    expect(purgeRes.blobKeys).toContain(`projects/${org.orgId}/${attSubBId}`);

    await withAdmin(async (c) => {
      for (const tbl of [
        'ludy_projects.task_attachment',
        'ludy_projects.task_attachment_blob_cleanup',
        'ludy_projects.project_issue_template',
      ]) {
        const cnt = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tbl} WHERE org_id = $1`, [org.orgId]);
        expect(cnt.rows[0]?.n).toBe(0);
      }
    });
  });
});
