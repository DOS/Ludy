// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 11 Slice 1 (#6339, parent #6290, ADR-0064):
//   1) Zero-setup defaults on task creation & board reads
//   2) Labels & Milestones CRUD, caps (50 labels/proj, 10/task, 50 active milestones/proj), duplicate checks
//   3) projects.task.set_metadata, board filters, TASK_CHECKED_OUT guard, ON DELETE SET NULL (milestone_id)
//   4) RBAC (viewer 403, plain member refused on milestones while project owner succeeds), #2604 private project, cross-org, agent refusal
//   5) le_scope-filtered milestone & label rollup counts
//   6) #2603 Client Portal non-leakage, Offboarding export, PDPL find+erase (collision-safe), and ludy_kernel.org_purge
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import type {
  ProjectBoard,
  ProjectLabelDeleteResult,
  ProjectLabelMutateResult,
  ProjectLabelsListResult,
  ProjectMilestoneDeleteResult,
  ProjectMilestoneMutateResult,
  ProjectMilestonesListResult,
  ProjectTaskSetMetadataResult,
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

suite('Projects Software Core Slice 1 (#6339, ADR-0064)', () => {
  const dbName = `ludy_test_proj_sw_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-sw-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-sw-s1-app-pw', ludy_worker: 'proj-sw-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-sw-s1-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-sw-s1-worker-pw';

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

  it('supports zero-setup defaults, CRUD/caps, metadata filters, TASK_CHECKED_OUT, and ON DELETE SET NULL', async () => {
    const owner = await newPerson('s1-owner');
    const member = await newPerson('s1-member');
    const viewer = await newPerson('s1-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Phần mềm Slice 1');

    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Core Platform',
    });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Other Project',
    });

    // Zero-setup defaults on plain task creation
    const { taskId: defaultTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Default shape task',
      assigneePositionId: null,
    });

    const initialBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    const defaultCard = initialBoard.tasks.find((t) => t.id === defaultTaskId);
    expect(defaultCard).toBeDefined();
    expect(defaultCard?.priority).toBe('none');
    expect(defaultCard?.issueType).toBe('task');
    expect(defaultCard?.milestoneId).toBeNull();
    expect(defaultCard?.milestoneName).toBeNull();
    expect(defaultCard?.labels).toEqual([]);
    expect(initialBoard.labels).toEqual([]);
    expect(initialBoard.milestones).toEqual([]);

    // Member can create/update/delete labels, while viewer is 403 forbidden
    const lblBug = await exec<ProjectLabelMutateResult>(member.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'Bug',
      colorToken: 'label-red',
      description: 'Regression bugs',
    });
    const lblApi = await exec<ProjectLabelMutateResult>(member.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'API',
      colorToken: 'label-blue',
    });
    const lblOtherProject = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: otherProjectId,
      name: 'OtherOnly',
      colorToken: 'neutral',
    });

    await expect(
      exec(viewer.userId, org.orgId, 'projects.label.create', {
        projectId,
        name: 'ViewerDenied',
        colorToken: 'neutral',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Case-insensitive duplicate rejected (409)
    await expect(
      exec(member.userId, org.orgId, 'projects.label.create', {
        projectId,
        name: 'bug',
        colorToken: 'neutral',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_LABEL_DUPLICATE', status: 409 });

    // Plain member (non-project-owner) refused on milestone writes (403); project owner succeeds
    await expect(
      exec(member.userId, org.orgId, 'projects.milestone.create', {
        projectId,
        name: 'MemberCannotCreate',
      }),
    ).rejects.toMatchObject({ status: 403 });

    const ms1 = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId,
      name: 'v1.0 Launch',
      description: 'First production release',
      targetOn: '2026-12-31',
    });
    const msOtherProject = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: otherProjectId,
      name: 'OtherRelease',
    });

    // Cross-project label / milestone rejected cleanly
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
        projectId,
        taskId: defaultTaskId,
        labelIds: [lblOtherProject.label.id],
      }),
    ).rejects.toMatchObject({ code: 'LABEL_NOT_FOUND', status: 404 });

    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
        projectId,
        taskId: defaultTaskId,
        milestoneId: msOtherProject.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_NOT_FOUND', status: 404 });

    // Create task with full Wave 11 metadata + update metadata on default task
    const { taskId: bugTaskId } = await exec<{ taskId: string }>(member.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Fix payment rounding',
      assigneePositionId: null,
      priority: 'urgent',
      issueType: 'bug',
      milestoneId: ms1.milestone.id,
      labelIds: [lblBug.label.id, lblApi.label.id],
      status: 'done',
    });

    const updatedMeta = await exec<ProjectTaskSetMetadataResult>(member.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: defaultTaskId,
      priority: 'high',
      issueType: 'feature',
      milestoneId: ms1.milestone.id,
      labelIds: [lblApi.label.id],
    });
    expect(updatedMeta.priority).toBe('high');
    expect(updatedMeta.issueType).toBe('feature');
    expect(updatedMeta.milestoneId).toBe(ms1.milestone.id);
    expect(updatedMeta.milestoneName).toBe('v1.0 Launch');
    expect(updatedMeta.labels.map((l) => l.name)).toEqual(['API']);

    // Board filters for priority, issueType, labelId, milestoneId
    const filteredUrgentBug = await query<ProjectBoard>(viewer.userId, org.orgId, 'projects.board', {
      projectId,
      priority: ['urgent'],
      issueType: ['bug'],
      labelId: lblBug.label.id,
      milestoneId: ms1.milestone.id,
    });
    expect(filteredUrgentBug.tasks.map((t) => t.id)).toEqual([bugTaskId]);
    expect(filteredUrgentBug.milestones?.find((m) => m.id === ms1.milestone.id)).toMatchObject({
      taskCount: 2,
      doneTaskCount: 1,
    });

    // TASK_CHECKED_OUT guard
    const { runId } = await seedAgentAndRun(org.orgId, owner.userId);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task
            SET checkout_run_id = $1,
                lock_expires_at = now() + interval '10 minutes'
          WHERE org_id = $2 AND id = $3`,
        [runId, org.orgId, defaultTaskId],
      );
    });
    await expect(
      exec(member.userId, org.orgId, 'projects.task.set_metadata', {
        projectId,
        taskId: defaultTaskId,
        priority: 'low',
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT', status: 409 });

    // Checked-out task belonging to another project must fail closed with 404 TASK_NOT_FOUND (no existence/lock leak)
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
        projectId: otherProjectId,
        taskId: defaultTaskId,
        priority: 'low',
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // ON DELETE SET NULL (milestone_id) preserves project_task when milestone deleted
    const deletedMs = await exec<ProjectMilestoneDeleteResult>(owner.userId, org.orgId, 'projects.milestone.delete', {
      projectId,
      milestoneId: ms1.milestone.id,
    });
    expect(deletedMs.deleted).toBe(true);
    const boardAfterMsDelete = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    const preservedCard = boardAfterMsDelete.tasks.find((t) => t.id === bugTaskId);
    expect(preservedCard).toBeDefined();
    expect(preservedCard?.milestoneId).toBeNull();
    expect(preservedCard?.milestoneName).toBeNull();
    expect(preservedCard?.priority).toBe('urgent');

    // Test label caps: max 50 labels/project, max 10 labels/task
    const extraLabelIds: string[] = [lblBug.label.id, lblApi.label.id];
    for (let i = 3; i <= 50; i++) {
      const created = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
        projectId,
        name: `L-${i}`,
        colorToken: 'neutral',
      });
      if (extraLabelIds.length < 10) {
        extraLabelIds.push(created.label.id);
      }
    }
    await expect(
      exec(owner.userId, org.orgId, 'projects.label.create', {
        projectId,
        name: 'L-51',
        colorToken: 'neutral',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_LABELS_MAX', status: 422 });

    const elevenLabels = [...extraLabelIds, lblOtherProject.label.id];
    expect(elevenLabels).toHaveLength(11);
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
        projectId,
        taskId: bugTaskId,
        labelIds: elevenLabels,
      }),
    ).rejects.toThrow();

    await exec<ProjectTaskSetMetadataResult>(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: bugTaskId,
      labelIds: extraLabelIds,
    });
    const listRes = await query<ProjectLabelsListResult>(owner.userId, org.orgId, 'projects.label.list', { projectId });
    expect(listRes.labels).toHaveLength(50);

    // Deleting a label removes join row and leaves task intact
    const delLbl = await exec<ProjectLabelDeleteResult>(owner.userId, org.orgId, 'projects.label.delete', {
      projectId,
      labelId: lblBug.label.id,
    });
    expect(delLbl.deleted).toBe(true);

    // Active milestone cap = 50; archived milestones excluded from active count
    for (let i = 1; i <= 50; i++) {
      await exec(owner.userId, org.orgId, 'projects.milestone.create', {
        projectId,
        name: `M-${i}`,
      });
    }
    await expect(
      exec(owner.userId, org.orgId, 'projects.milestone.create', {
        projectId,
        name: 'M-51',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_MILESTONES_MAX', status: 422 });

    const msList = await query<ProjectMilestonesListResult>(owner.userId, org.orgId, 'projects.milestone.list', { projectId });
    expect(msList.milestones).toHaveLength(50);
    await exec(owner.userId, org.orgId, 'projects.milestone.update', {
      projectId,
      milestoneId: msList.milestones[0]!.id,
      status: 'archived',
    });
    // Reusing archived name succeeds cleanly
    const reusedMs = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId,
      name: 'M-1',
    });
    expect(reusedMs.milestone.name).toBe('M-1');
  });

  it('enforces le_scope rollup isolation, #2604 privacy, cross-org/agent isolation, #2603 portal non-leakage, export, PDPL, and org_purge', async () => {
    const owner = await newPerson('s1-iso-owner');
    const branchMember = await newPerson('s1-iso-branch');
    const invitedMember = await newPerson('s1-iso-invited');
    const uninvitedMember = await newPerson('s1-iso-uninvited');
    const outsider = await newPerson('s1-iso-outsider');

    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Cách ly Phần mềm');
    const otherOrg = await createOrg(rt, asUser(outsider.userId), 'Công ty Ngoài');

    await inviteAndAccept(owner.userId, org.orgId, branchMember.email, branchMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, invitedMember.email, invitedMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, uninvitedMember.email, uninvitedMember.userId, 'member');

    let leA = '';
    let leB = '';
    let tA = '';
    let tB = '';
    await withAdmin(async (c) => {
      leA = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])).rows[0]
        ?.id as string;
      leB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, branchMember.userId, leA, owner.userId],
      );
      tA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Task Entity A', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, leA],
        )
      ).rows[0]?.id as string;
      tB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Task Entity B', 'human', 'user', $2, 'done') RETURNING id`,
          [org.orgId, leB],
        )
      ).rows[0]?.id as string;
    });

    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Org Project LE',
    });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: orgProjId, taskId: tA });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: orgProjId, taskId: tB });

    const { label: leLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: orgProjId,
      name: 'alice@sw.test tag',
      colorToken: 'label-purple',
      description: 'Contact alice@sw.test',
    });
    const { milestone: leMs } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Release alice@sw.test',
      description: 'Owner alice@sw.test signoff',
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId: orgProjId,
      taskId: tA,
      priority: 'high',
      issueType: 'improvement',
      milestoneId: leMs.id,
      labelIds: [leLabel.id],
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId: orgProjId,
      taskId: tB,
      priority: 'urgent',
      issueType: 'bug',
      milestoneId: leMs.id,
      labelIds: [leLabel.id],
    });

    // Owner sees 2 tasks (1 done) on milestone and label; branchMember (restricted to leA) sees ONLY 1 task (0 done)
    const ownerBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: orgProjId });
    expect(ownerBoard.milestones?.find((m) => m.id === leMs.id)).toMatchObject({ taskCount: 2, doneTaskCount: 1 });
    expect(ownerBoard.labels?.find((l) => l.id === leLabel.id)?.taskCount).toBe(2);

    const branchBoard = await query<ProjectBoard>(branchMember.userId, org.orgId, 'projects.board', { projectId: orgProjId });
    expect(branchBoard.hiddenByEntityCount).toBe(1);
    expect(branchBoard.milestones?.find((m) => m.id === leMs.id)).toMatchObject({ taskCount: 1, doneTaskCount: 0 });
    expect(branchBoard.labels?.find((l) => l.id === leLabel.id)?.taskCount).toBe(1);

    // branchMember cannot mutate hidden tB metadata (TASK_NOT_FOUND)
    await expect(
      exec(branchMember.userId, org.orgId, 'projects.task.set_metadata', {
        projectId: orgProjId,
        taskId: tB,
        priority: 'low',
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // #2604 private project isolation + invited project owner milestone write
    const { projectId: privProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Private Project',
      visibility: 'private',
      ownerUserId: invitedMember.userId,
    });
    await exec<ProjectLabelMutateResult>(invitedMember.userId, org.orgId, 'projects.label.create', {
      projectId: privProjId,
      name: 'SecretLabel',
      colorToken: 'destructive',
    });
    await exec<ProjectMilestoneMutateResult>(invitedMember.userId, org.orgId, 'projects.milestone.create', {
      projectId: privProjId,
      name: 'SecretMilestone',
    });

    await expect(query(uninvitedMember.userId, org.orgId, 'projects.label.list', { projectId: privProjId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      status: 404,
    });
    await expect(query(uninvitedMember.userId, org.orgId, 'projects.milestone.list', { projectId: privProjId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      status: 404,
    });
    await expect(query(outsider.userId, otherOrg.orgId, 'projects.label.list', { projectId: orgProjId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      status: 404,
    });

    // Agent actor rejected from Wave 11 commands/queries and direct SQL reads
    const { actor: agentActor } = await seedAgentAndRun(org.orgId, owner.userId);
    await expect(rt.query('projects.label.list', { projectId: orgProjId }, { actor: agentActor, orgId: org.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      rt.execute(
        'projects.task.set_metadata',
        { projectId: orgProjId, taskId: tA, priority: 'low' },
        { actor: agentActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // #2603 Client Portal non-leakage check
    const rawToken = 'portal-slice1-nonleak-token-0123456789';
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    await withAdmin(async (c) => {
      const linkRow = await c.query<{ id: string }>(
        `INSERT INTO ludy_projects.portal_link (org_id, project_id, label, token_hash, allow_client_feedback, show_due_date, expires_at, created_by)
         VALUES ($1, $2, 'Portal Check', $3, false, false, now() + interval '7 days', $4)
         RETURNING id`,
        [org.orgId, orgProjId, tokenHash, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, client_title, sort_order, added_by)
         VALUES ($1, $2, $3, $4, 'Client Visible Task', 1, $5)`,
        [org.orgId, linkRow.rows[0]!.id, orgProjId, tA, owner.userId],
      );
    });
    const appClient = await appPool!.connect();
    try {
      const viewRes = await appClient.query<{
        page: {
          tasks?: Array<Record<string, unknown>>;
          milestones?: Array<Record<string, unknown>>;
        };
      }>(
        `SELECT page FROM ludy_projects.portal_link_view_v2($1)`,
        [tokenHash],
      );
      const portalTask = viewRes.rows[0]?.page.tasks?.[0];
      expect(portalTask).toBeDefined();
      expect(portalTask).not.toHaveProperty('priority');
      expect(portalTask).not.toHaveProperty('issueType');
      expect(portalTask).not.toHaveProperty('issue_type');
      // Wave 19A (#8700): portal exposes milestoneId and allowlist-only milestone progress (never counting unshared task tB).
      expect(portalTask).toMatchObject({ milestoneId: leMs.id });
      expect(portalTask).not.toHaveProperty('milestone_id');
      expect(portalTask).not.toHaveProperty('milestoneName');
      expect(portalTask).not.toHaveProperty('labels');
      expect(viewRes.rows[0]?.page.milestones).toEqual([
        expect.objectContaining({
          id: leMs.id,
          totalTasks: 1,
          doneTasks: 0,
          progressPct: 0,
        }),
      ]);
    } finally {
      appClient.release();
    }

    // Offboarding export includes project_label, project_task_label, project_milestone
    const exportedLines: string[] = [];
    for (const exportTable of ['projects.project_label', 'projects.project_task_label', 'projects.project_milestone']) {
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
    expect(exportedJson).toContain('alice@sw.test tag');
    expect(exportedJson).toContain('Release alice@sw.test');
    expect(exportedJson).toContain(leLabel.id);

    // PDPL find + collision-safe erase
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'alice@sw.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const cols = found.matches.map((m) => m.column);
    expect(cols).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_label.name',
        'ludy_projects.project_label.description',
        'ludy_projects.project_milestone.name',
        'ludy_projects.project_milestone.description',
      ]),
    );

    // Seed existing and simultaneous redaction collisions:
    // 1) An untouched label/milestone with exact redaction name
    // 2) A row whose description alone matches PII while its name already matches the redacted target
    // 3) A sibling row created in the same batch whose redacted name matches both (exercises right(id, 8) + m2.name_matched)
    await exec(owner.userId, org.orgId, 'projects.label.create', {
      projectId: orgProjId,
      name: '[đã xóa] tag',
      colorToken: 'neutral',
    });
    const { label: descOnlyLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: orgProjId,
      name: '[đã xóa] desc-only',
      colorToken: 'neutral',
      description: 'Desc alice@sw.test',
    });
    const { label: sameWindowLabel } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: orgProjId,
      name: 'alice@sw.test desc-only',
      colorToken: 'neutral',
    });
    await exec(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Release [đã xóa]',
    });
    const { milestone: descOnlyMs } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Milestone [đã xóa]',
      description: 'Desc alice@sw.test',
    });
    const { milestone: sameWindowMs } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Milestone alice@sw.test',
    });

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'alice@sw.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    await withAdmin(async (c) => {
      const lblAfter = await c.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM ludy_projects.project_label WHERE org_id = $1 AND id = $2`,
        [org.orgId, leLabel.id],
      );
      expect(lblAfter.rows[0]?.name).not.toContain('alice@sw.test');
      expect(lblAfter.rows[0]?.description).not.toContain('alice@sw.test');

      const sameLbl = await c.query<{ name: string }>(
        `SELECT name FROM ludy_projects.project_label WHERE org_id = $1 AND id = $2`,
        [org.orgId, sameWindowLabel.id],
      );
      expect(sameLbl.rows[0]?.name).toBe(`[đã xóa] desc-only ${sameWindowLabel.id.slice(-8)}`);
      const descLbl = await c.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM ludy_projects.project_label WHERE org_id = $1 AND id = $2`,
        [org.orgId, descOnlyLabel.id],
      );
      expect(descLbl.rows[0]?.name).toBe('[đã xóa] desc-only');
      expect(descLbl.rows[0]?.description).not.toContain('alice@sw.test');

      const msAfter = await c.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM ludy_projects.project_milestone WHERE org_id = $1 AND id = $2`,
        [org.orgId, leMs.id],
      );
      expect(msAfter.rows[0]?.name).not.toContain('alice@sw.test');
      expect(msAfter.rows[0]?.description).not.toContain('alice@sw.test');

      const sameMs = await c.query<{ name: string }>(
        `SELECT name FROM ludy_projects.project_milestone WHERE org_id = $1 AND id = $2`,
        [org.orgId, sameWindowMs.id],
      );
      expect(sameMs.rows[0]?.name).toBe(`Milestone [đã xóa] ${sameWindowMs.id.slice(-8)}`);
      const descMs = await c.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM ludy_projects.project_milestone WHERE org_id = $1 AND id = $2`,
        [org.orgId, descOnlyMs.id],
      );
      expect(descMs.rows[0]?.name).toBe('Milestone [đã xóa]');
      expect(descMs.rows[0]?.description).not.toContain('alice@sw.test');
    });

    // ludy_kernel.org_purge cleanly deletes project_task_label, project_label, and project_milestone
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
      for (const tbl of ['ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_milestone']) {
        const cnt = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tbl} WHERE org_id = $1`, [org.orgId]);
        expect(cnt.rows[0]?.n).toBe(0);
      }
    });
  });
});
