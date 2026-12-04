// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 11 Slice 3 (#6341, parent #6290, ADR-0064):
//   1) projects.issue.triage_suggest_source supports both taskId and draft { title, description } modes
//   2) Deterministic candidate filtering (open only, != target taskId, updated_at DESC + task_id ASC, cap 30) & labels (name ASC + id ASC, cap 50)
//   3) Human WRITERS only: viewer 403, agent actor 403, #2604 private project 404, cross-org 404, archived project 409
//   4) le_scope filtering: hidden legal-entity target task returns 404 and hidden entity tasks are excluded from the 30 candidates
//   5) Zero leakage of notes / binary attachments / capacity / time rates and zero DB writes
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectLabelMutateResult } from '@ludy/kernel-contract';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries, type ProjectIssueTriageSuggestSource } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Software Core Slice 3 DB (#6341, ADR-0064)', () => {
  const dbName = `ludy_test_proj_sw_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-sw-s3.test`;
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

  async function seedAgentActor(orgId: string, createdBy: string): Promise<AgentActor> {
    const agentId = randomUUID();
    const runId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, 'org_chart', 'R1', 'active', $4)`,
        [orgId, agentId, `Agent-${agentId.slice(0, 8)}`, createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'projects', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
    });
    return { type: 'agent', agentId, runId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown) =>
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-sw-s3-app-pw', ludy_worker: 'proj-sw-s3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-sw-s3-app-pw';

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
    await Promise.allSettled([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces RBAC, private-project, cross-org, le_scope, deterministic 30-task cap, and zero DB writes', async () => {
    const owner = await newPerson('s3-owner');
    const member = await newPerson('s3-member');
    const branchMember = await newPerson('s3-branch');
    const viewer = await newPerson('s3-viewer');
    const outsider = await newPerson('s3-outsider');

    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty Slice 3');
    const otherOrg = await createOrg(rt, asUser(outsider.userId), 'Cong ty Ngoai');

    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, branchMember.email, branchMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const agentActor = await seedAgentActor(org.orgId, owner.userId);

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Software Core',
    });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Other Project',
    });
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret Project',
      visibility: 'private',
      ownerUserId: member.userId,
    });
    const { projectId: archivedProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Archived Project',
    });
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId: archivedProjectId });

    // Labels ordered deterministically by name ASC, id ASC.
    const { label: labelZ } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'Z-Urgent',
      colorToken: 'destructive',
    });
    const { label: labelA } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId,
      name: 'A-Bug',
      colorToken: 'label-red',
    });

    // GitHub prefix for taskKey verification on candidate tasks.
    const ghConn = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'github_app',
        externalAccountId: `inst-${randomUUID().slice(0, 8)}`,
        displayName: 'acme-s3',
        scopes: [],
        expiresAt: null,
        credential: { keyId: 'k1', envelope: 'AAECAwQFBgcICQoLDA0ODw==' },
      },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.github.binding.save',
      {
        projectId,
        channelConnectionId: ghConn.connectionId,
        githubEnabled: true,
        taskKeyPrefix: 'SWC',
      },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Legal entities for le_scope isolation testing (insert tasks directly with target legal_entity_id; immutable after insert).
    let leA = '';
    let leB = '';
    let targetTaskId = '';
    let hiddenTaskId = '';
    const seededOpenIds: string[] = [];

    await withAdmin(async (c) => {
      leA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh A', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      leB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh B', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, branchMember.userId, leA, owner.userId],
      );

      // Target task in leA (tainted: true to prove taint bit propagates).
      targetTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, description, source, created_by_type, legal_entity_id, status, tainted)
           VALUES ($1, 'Target XML export bug', 'Export breaks on multi-byte characters.', 'human', 'user', $2, 'todo', true)
           RETURNING id`,
          [org.orgId, leA],
        )
      ).rows[0]?.id as string;

      // Hidden open task in leB.
      hiddenTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status, updated_at)
           VALUES ($1, 'HIDDEN_ENTITY_B_TASK', 'human', 'user', $2, 'todo', '2028-02-01T00:00:00.000Z')
           RETURNING id`,
          [org.orgId, leB],
        )
      ).rows[0]?.id as string;

      // Seed 35 open tasks in leA with controlled timestamps (including tied updated_at on two newest tasks).
      for (let i = 0; i < 35; i += 1) {
        const ts =
          i < 2
            ? '2028-01-31T00:00:00.000Z'
            : new Date(Date.UTC(2028, 0, 30, 0, 0, 0) - i * 60_000).toISOString();
        const seededId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status, updated_at)
             VALUES ($1, $2, 'human', 'user', $3, 'todo', $4)
             RETURNING id`,
            [org.orgId, `Open candidate ${String(i).padStart(2, '0')}`, leA, ts],
          )
        ).rows[0]?.id as string;
        seededOpenIds.push(seededId);
      }
    });

    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId, taskId: targetTaskId });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId, taskId: hiddenTaskId });
    for (const seededId of seededOpenIds) {
      await exec(owner.userId, org.orgId, 'projects.task.add', { projectId, taskId: seededId });
    }
    const tieTaskIds = [seededOpenIds[0]!, seededOpenIds[1]!].sort();

    // Seed secret attachment on targetTaskId (must never leak in triage_suggest_source).
    const secretAttachmentId = randomUUID();
    const targetProjectTaskId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
        [org.orgId, projectId, targetTaskId],
      );
      return r.rows[0]!.id;
    });
    await exec(owner.userId, org.orgId, 'projects.task.attachment.create', {
      attachmentId: secretAttachmentId,
      projectId,
      projectTaskId: targetProjectTaskId,
      filename: 'TOP_SECRET_ATTACHMENT_DO_NOT_LEAK.pdf',
      contentType: 'application/pdf',
      sizeBytes: 128,
      sha256: 'a'.repeat(64),
      storageKey: `projects/${org.orgId}/${secretAttachmentId}`,
    });

    // Done & cancelled tasks (must be excluded from candidateTasks).
    const { taskId: doneTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'EXCLUDED_DONE_TASK',
      assigneePositionId: null,
      status: 'done',
    });
    const { taskId: cancelledTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'EXCLUDED_CANCELLED_TASK',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', {
      id: cancelledTaskId,
      status: 'cancelled',
    });

    // Task inside another project (must fail with TASK_NOT_FOUND when queried against projectId).
    const { taskId: foreignProjectTaskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: otherProjectId,
      title: 'Other project task',
      assigneePositionId: null,
    });

    const snapshotCounts = async () =>
      withAdmin(async (c) => {
        const tasksCount = Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.task WHERE org_id = $1`, [org.orgId])).rows[0]!.n);
        const auditCount = Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1`, [org.orgId])).rows[0]!.n);
        return { tasksCount, auditCount };
      });
    const beforeCounts = await snapshotCounts();

    // 1. Agent actor & viewer are refused with 403 FORBIDDEN.
    await expect(
      rt.query<ProjectIssueTriageSuggestSource>(
        'projects.issue.triage_suggest_source',
        { projectId, taskId: targetTaskId },
        { actor: agentActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      query<ProjectIssueTriageSuggestSource>(viewer.userId, org.orgId, 'projects.issue.triage_suggest_source', {
        projectId,
        taskId: targetTaskId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Private project (#2604), cross-org, wrong-project taskId, and archived project guards.
    await expect(
      query<ProjectIssueTriageSuggestSource>(branchMember.userId, org.orgId, 'projects.issue.triage_suggest_source', {
        projectId: privateProjectId,
        title: 'Probe secret project',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      query<ProjectIssueTriageSuggestSource>(outsider.userId, otherOrg.orgId, 'projects.issue.triage_suggest_source', {
        projectId,
        title: 'Cross org probe',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      query<ProjectIssueTriageSuggestSource>(owner.userId, org.orgId, 'projects.issue.triage_suggest_source', {
        projectId,
        taskId: foreignProjectTaskId,
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    await expect(
      query<ProjectIssueTriageSuggestSource>(owner.userId, org.orgId, 'projects.issue.triage_suggest_source', {
        projectId: archivedProjectId,
        title: 'Archived project check',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // Invited project owner CAN read their private project in draft mode.
    const privateSource = await query<ProjectIssueTriageSuggestSource>(
      member.userId,
      org.orgId,
      'projects.issue.triage_suggest_source',
      { projectId: privateProjectId, title: 'Draft inside private project', description: 'Internal details' },
    );
    expect(privateSource.issue).toEqual({
      source: 'draft',
      title: 'Draft inside private project',
      description: 'Internal details',
      tainted: false,
    });

    // 3. le_scope isolation for branchMember (restricted to leA): hiddenTaskId is 404 directly and omitted from candidates.
    await expect(
      query<ProjectIssueTriageSuggestSource>(branchMember.userId, org.orgId, 'projects.issue.triage_suggest_source', {
        projectId,
        taskId: hiddenTaskId,
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    const branchSource = await query<ProjectIssueTriageSuggestSource>(
      branchMember.userId,
      org.orgId,
      'projects.issue.triage_suggest_source',
      { projectId, taskId: targetTaskId },
    );
    expect(branchSource.issue).toEqual({
      source: 'task',
      taskId: targetTaskId,
      title: 'Target XML export bug',
      description: 'Export breaks on multi-byte characters.',
      tainted: true,
    });
    expect(branchSource.labels.map((l) => l.id)).toEqual([labelA.id, labelZ.id]);
    expect(branchSource.candidateTasks).toHaveLength(30);
    expect(branchSource.candidateTasks.some((c) => c.taskId === hiddenTaskId)).toBe(false);
    expect(branchSource.candidateTasks.some((c) => c.taskId === targetTaskId)).toBe(false);
    expect(branchSource.candidateTasks.some((c) => c.taskId === doneTaskId || c.taskId === cancelledTaskId)).toBe(false);
    // Tied updated_at breaks deterministically by task_id ASC.
    expect(branchSource.candidateTasks[0]?.taskId).toBe(tieTaskIds[0]);
    expect(branchSource.candidateTasks[1]?.taskId).toBe(tieTaskIds[1]);
    expect(branchSource.candidateTasks[0]?.taskKey).toMatch(/^SWC-\d+$/);

    // Owner sees hiddenTaskId first (updated_at 2028-02-01) because owner is not le_scope-restricted.
    const ownerSource = await query<ProjectIssueTriageSuggestSource>(
      owner.userId,
      org.orgId,
      'projects.issue.triage_suggest_source',
      { projectId, title: 'New draft issue' },
    );
    expect(ownerSource.candidateTasks).toHaveLength(30);
    expect(ownerSource.candidateTasks[0]?.taskId).toBe(hiddenTaskId);
    expect(JSON.stringify(ownerSource)).not.toContain('TOP_SECRET_ATTACHMENT_DO_NOT_LEAK');

    // 4. Zero DB writes occurred during read-only source queries.
    const afterCounts = await snapshotCounts();
    expect(afterCounts).toEqual(beforeCounts);
  });
});
