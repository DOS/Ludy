// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 12 Slice 1 (#6486, parent #6483, ADR-0065):
//   1) Project-scoped saved views CRUD, 30-view cap per (org, project, user), cross-project filter rejection (422)
//   2) Saved view RBAC (viewer no share, admin vs non-owner member on shared, private views hidden, #2604 private project, agent 403)
//   3) Project board multi-label filter (labelIds) and priority / story_points (NULLS LAST) sorting
//   4) Atomic projects.task.bulk_update: happy path + rollback guards (checked-out, cross-project, hidden le_scope,
//      OUTSIDE_LEGAL_ENTITY, CYCLE_COMPLETED, >10 labels cap, archived project, empty/conflict input)
//   5) Lifecycle: offboarding export (shared only), PDPL find+erase (collision-safe), member cascade delete, org_purge
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_SAVED_VIEWS_MAX,
  type ProjectBoard,
  type ProjectLabelMutateResult,
  type ProjectMilestoneMutateResult,
  type ProjectSavedViewListResult,
  type ProjectSavedViewSaveResult,
  type ProjectTaskBulkUpdateResult,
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

suite('Projects Delivery Pro Slice 1 (#6486, ADR-0065)', () => {
  const dbName = `ludy_test_proj_dp_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-dp-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-dp-s1-app-pw', ludy_worker: 'proj-dp-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-dp-s1-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-dp-s1-worker-pw';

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

  it('supports project saved views CRUD, 30-view cap, cross-project rejection, RBAC, and board multi-label + priority/points sort', async () => {
    const owner = await newPerson('sv-owner');
    const admin = await newPerson('sv-admin');
    const member = await newPerson('sv-member');
    const viewer = await newPerson('sv-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Saved View Org');
    await inviteAndAccept(owner.userId, org.orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId: projA } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Project Alpha',
    });
    await exec(owner.userId, org.orgId, 'projects.project.update', {
      projectId: projA,
      cyclesEnabled: true,
      pointsEnabled: true,
    });
    const { projectId: projB } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Project Beta',
    });
    await exec(owner.userId, org.orgId, 'projects.project.update', {
      projectId: projB,
      cyclesEnabled: true,
    });
    const { projectId: privProj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Private Project',
      visibility: 'private',
      ownerUserId: member.userId,
    });

    const { label: lblA1 } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: projA,
      name: 'Frontend',
      colorToken: 'label-blue',
    });
    const { label: lblA2 } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: projA,
      name: 'Backend',
      colorToken: 'label-green',
    });
    const { label: lblB } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
      projectId: projB,
      name: 'BetaOnly',
      colorToken: 'label-red',
    });
    const { milestone: msA } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: projA,
      name: 'v1.0',
    });
    const { milestone: msB } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: projB,
      name: 'v2.0',
    });
    const { cycle: cycB } = await exec<{ cycle: { id: string } }>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId: projB,
      name: 'Beta Sprint 1',
      startsOn: '2026-12-01',
      endsOn: '2026-12-14',
    });

    // Viewer can create private saved view, cannot create or toggle shared=true
    await expect(
      exec(viewer.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'Viewer Shared',
        viewMode: 'board',
        filters: {},
        shared: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const { viewId: viewerPrivateId } = await exec<ProjectSavedViewSaveResult>(viewer.userId, org.orgId, 'projects.saved_view.save', {
      projectId: projA,
      name: 'Viewer Private',
      viewMode: 'list',
      filters: { labelIds: [lblA1.id], milestoneId: msA.id },
      sort: { field: 'priority', dir: 'desc' },
      shared: false,
    });
    await expect(
      exec(viewer.userId, org.orgId, 'projects.saved_view.set_shared', { viewId: viewerPrivateId, shared: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner cannot read viewer's private saved view
    const ownerInitialList = await query<ProjectSavedViewListResult>(owner.userId, org.orgId, 'projects.saved_view.list', {
      projectId: projA,
    });
    expect(ownerInitialList.views.some((v) => v.id === viewerPrivateId)).toBe(false);

    // Cross-project filter references are rejected with 422
    await expect(
      exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'Cross label',
        filters: { labelIds: [lblB.id] },
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_INVALID', status: 422 });
    await expect(
      exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'Cross milestone',
        filters: { milestoneId: msB.id },
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_INVALID', status: 422 });
    await expect(
      exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'Cross cycle',
        filters: { cycleFilter: { mode: 'cycle', cycleId: cycB.id } },
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_INVALID', status: 422 });

    // Member creates shared view; case-insensitive name collision rejected (409)
    const { viewId: sharedId } = await exec<ProjectSavedViewSaveResult>(member.userId, org.orgId, 'projects.saved_view.save', {
      projectId: projA,
      name: 'Sprint Bugs',
      viewMode: 'analytics',
      filters: { issueType: 'bug', labelIds: [lblA1.id, lblA2.id] },
      sort: { field: 'story_points', dir: 'desc' },
      shared: true,
    });
    await expect(
      exec(member.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'sprint bugs',
        viewMode: 'board',
        filters: {},
        shared: false,
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_NAME_TAKEN', status: 409 });

    // Another member sees shared view with canChange=false; viewer cannot update member's shared view
    const viewerList = await query<ProjectSavedViewListResult>(viewer.userId, org.orgId, 'projects.saved_view.list', {
      projectId: projA,
    });
    const sharedSeenByViewer = viewerList.views.find((v) => v.id === sharedId);
    expect(sharedSeenByViewer).toMatchObject({ viewMode: 'analytics', canChange: false, mine: false, shared: true });
    await expect(
      exec(viewer.userId, org.orgId, 'projects.saved_view.rename', { viewId: sharedId, name: 'Hijack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Admin CAN update and rename member's shared view, CANNOT unshare member's shared view
    await exec(admin.userId, org.orgId, 'projects.saved_view.rename', { viewId: sharedId, name: 'Team Bugs' });
    await exec(admin.userId, org.orgId, 'projects.saved_view.save', {
      viewId: sharedId,
      viewMode: 'timeline',
      filters: { priority: 'urgent' },
      sort: { field: 'priority', dir: 'desc' },
    });
    await expect(
      exec(admin.userId, org.orgId, 'projects.saved_view.set_shared', { viewId: sharedId, shared: false }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Creator demoted to viewer cannot overwrite filters or rename their shared view (403),
    // but can still unshare and delete it.
    await rt.execute(
      'kernel.member.change_role',
      { userId: member.userId, role: 'viewer' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      exec(member.userId, org.orgId, 'projects.saved_view.save', {
        viewId: sharedId,
        viewMode: 'board',
        filters: {},
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(member.userId, org.orgId, 'projects.saved_view.rename', { viewId: sharedId, name: 'Demoted Hijack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Creator (even while viewer) can unshare and delete; admin loses access once unshared
    await exec(member.userId, org.orgId, 'projects.saved_view.set_shared', { viewId: sharedId, shared: false });
    await expect(
      exec(admin.userId, org.orgId, 'projects.saved_view.rename', { viewId: sharedId, name: 'After Unshare' }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_NOT_FOUND', status: 404 });
    await exec(member.userId, org.orgId, 'projects.saved_view.delete', { viewId: sharedId });
    await rt.execute(
      'kernel.member.change_role',
      { userId: member.userId, role: 'member' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Enforce 30-view cap per (org_id, project_id, user_id)
    for (let i = 1; i <= PROJECT_SAVED_VIEWS_MAX; i++) {
      await exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: `View ${String(i).padStart(2, '0')}`,
        viewMode: 'board',
        filters: {},
        shared: false,
      });
    }
    await expect(
      exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'View 31',
        viewMode: 'board',
        filters: {},
        shared: false,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_SAVED_VIEWS_LIMIT', status: 422 });
    // Same user can still save in projB (cap is per project!)
    const { viewId: projBView } = await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: projB,
      name: 'Proj B View',
      viewMode: 'board',
      filters: {},
      shared: false,
    });
    expect(projBView).toBeTruthy();

    // Private project saved views stay hidden from uninvited plain members/viewers (#2604),
    // while org admin sees shared=true views only (never member's personal shared=false view).
    const { viewId: privView } = await exec<ProjectSavedViewSaveResult>(member.userId, org.orgId, 'projects.saved_view.save', {
      projectId: privProj,
      name: 'Secret Sprint View',
      shared: true,
      filters: {},
    });
    const { viewId: privPersonalView } = await exec<ProjectSavedViewSaveResult>(member.userId, org.orgId, 'projects.saved_view.save', {
      projectId: privProj,
      name: 'Member Private Only View',
      shared: false,
      filters: {},
    });
    await expect(
      query(viewer.userId, org.orgId, 'projects.saved_view.list', { projectId: privProj }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    const adminPrivList = await query<ProjectSavedViewListResult>(admin.userId, org.orgId, 'projects.saved_view.list', {
      projectId: privProj,
    });
    expect(adminPrivList.views.some((v) => v.id === privView)).toBe(true);
    expect(adminPrivList.views.some((v) => v.id === privPersonalView)).toBe(false);
    await exec(member.userId, org.orgId, 'projects.saved_view.delete', { viewId: privPersonalView });
    await exec(member.userId, org.orgId, 'projects.saved_view.delete', { viewId: privView });

    // Org-chart agents are blocked from saved view commands & queries
    const { actor: agentActor } = await seedAgentAndRun(org.orgId, owner.userId);
    await expect(
      rt.query('projects.saved_view.list', { projectId: projA }, { actor: agentActor, orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      rt.execute(
        'projects.saved_view.save',
        { projectId: projA, name: 'Agent view', filters: {} },
        { actor: agentActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Multi-label filter (labelIds) and priority / story_points sort on projects.board
    const tUrgent = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Urgent frontend task',
        assigneePositionId: null,
        priority: 'urgent',
        labelIds: [lblA1.id],
      })
    ).taskId;
    const tMedium = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Medium backend task',
        assigneePositionId: null,
        priority: 'medium',
        labelIds: [lblA2.id],
      })
    ).taskId;
    const tNone = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Unlabeled none priority task',
        assigneePositionId: null,
        priority: 'none',
      })
    ).taskId;
    await exec(owner.userId, org.orgId, 'projects.task.set_points', {
      projectId: projA,
      taskId: tMedium,
      storyPoints: 8,
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_points', {
      projectId: projA,
      taskId: tUrgent,
      storyPoints: 3,
    });

    const multiLabelBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      labelIds: [lblA1.id, lblA2.id],
    });
    expect(multiLabelBoard.tasks.map((t) => t.id).sort()).toEqual([tMedium, tUrgent].sort());

    const priorityDescBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      sort: { field: 'priority', dir: 'desc' },
    });
    expect(priorityDescBoard.tasks.map((t) => t.id)).toEqual([tUrgent, tMedium, tNone]);

    const priorityAscBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      sort: { field: 'priority', dir: 'asc' },
    });
    expect(priorityAscBoard.tasks.map((t) => t.id)).toEqual([tNone, tMedium, tUrgent]);

    const pointsDescBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      sort: { field: 'story_points', dir: 'desc' },
    });
    expect(pointsDescBoard.tasks.map((t) => t.id)).toEqual([tMedium, tUrgent, tNone]);

    const pointsAscBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      sort: { field: 'story_points', dir: 'asc' },
    });
    expect(pointsAscBoard.tasks.map((t) => t.id)).toEqual([tUrgent, tMedium, tNone]);
  });

  it('executes atomic bulk_update with deterministic locking and rolls back on lease, cross-project, le_scope, label cap, and completed cycle failures', async () => {
    const owner = await newPerson('bulk-owner');
    const branchMember = await newPerson('bulk-branch');
    const viewer = await newPerson('bulk-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Bulk Org');
    await inviteAndAccept(owner.userId, org.orgId, branchMember.email, branchMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    let leA = '';
    let leB = '';
    let t1 = '';
    let t2 = '';
    let tHidden = '';
    let tCheckedOut = '';
    let seatBId = '';

    await withAdmin(async (c) => {
      leA = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])).rows[0]
        ?.id as string;
      leB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch B', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, branchMember.userId, leA, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, viewer.userId, leB, owner.userId],
      );
      seatBId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
           VALUES ($1, 'Seat B Only', 'projects', 'projects.member', $2, ARRAY[$3]::text[], 'active') RETURNING id`,
          [org.orgId, viewer.userId, leB],
        )
      ).rows[0]?.id as string;

      for (const [label, entityId] of [
        ['t1', leA],
        ['t2', leA],
        ['tHidden', leB],
        ['tCheckedOut', leA],
      ] as const) {
        const rowId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
             VALUES ($1, $2, 'human', 'user', $3, 'todo') RETURNING id`,
            [org.orgId, `Task ${label}`, entityId],
          )
        ).rows[0]?.id as string;
        if (label === 't1') t1 = rowId;
        if (label === 't2') t2 = rowId;
        if (label === 'tHidden') tHidden = rowId;
        if (label === 'tCheckedOut') tCheckedOut = rowId;
      }
    });

    const { projectId: proj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Bulk Project',
    });
    await exec(owner.userId, org.orgId, 'projects.project.update', {
      projectId: proj,
      cyclesEnabled: true,
    });
    await exec(owner.userId, org.orgId, 'projects.column.init_defaults', { projectId: proj });
    const { projectId: otherProj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Other Bulk Project',
    });
    const { taskId: tOtherProj } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: otherProj,
      title: 'Other project task',
      assigneePositionId: null,
    });

    for (const tid of [t1, t2, tHidden, tCheckedOut]) {
      await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: proj, taskId: tid });
    }

    const { positionId: seatA } = await rt.execute<{ positionId: string }>(
      'kernel.position.create',
      {
        title: 'Owner Seat',
        module: 'projects',
        roleKey: 'projects.lead',
        leScope: ['*'],
      },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.position.assign',
      {
        id: seatA,
        holder: { type: 'user', userId: owner.userId },
      },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const { cycle: activeCycle } = await exec<{ cycle: { id: string } }>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId: proj,
      name: 'Sprint 1',
      startsOn: '2026-12-01',
      endsOn: '2026-12-14',
    });
    const { cycle: completedCycle } = await exec<{ cycle: { id: string } }>(owner.userId, org.orgId, 'projects.cycle.create', {
      projectId: proj,
      name: 'Sprint 0',
      startsOn: '2026-11-01',
      endsOn: '2026-11-14',
    });
    await exec(owner.userId, org.orgId, 'projects.cycle.start', { projectId: proj, cycleId: completedCycle.id });
    await exec(owner.userId, org.orgId, 'projects.cycle.complete', {
      projectId: proj,
      cycleId: completedCycle.id,
      carryover: { mode: 'none' },
    });

    const { milestone: ms } = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: proj,
      name: 'GA',
    });
    const createdLabels: string[] = [];
    for (let i = 1; i <= 11; i++) {
      const { label } = await exec<ProjectLabelMutateResult>(owner.userId, org.orgId, 'projects.label.create', {
        projectId: proj,
        name: `L${String(i).padStart(2, '0')}`,
        colorToken: 'neutral',
      });
      createdLabels.push(label.id);
    }

    const boardBefore = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: proj });
    const inProgressCol = boardBefore.columns?.find((c) => c.taskStatus === 'in_progress');
    expect(inProgressCol).toBeDefined();

    // Viewer refused (WRITERS only)
    await expect(
      exec(viewer.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [tHidden],
        priority: 'high',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Empty / conflicting payloads rejected (422)
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1],
        addLabelIds: [],
      }),
    ).rejects.toThrow();
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1],
        addLabelIds: [createdLabels[0]!],
        removeLabelIds: [createdLabels[0]!],
      }),
    ).rejects.toMatchObject({ code: 'BULK_LABEL_CONFLICT', status: 422 });

    // Completed cycle rejected
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1],
        cycleId: completedCycle.id,
      }),
    ).rejects.toMatchObject({ code: 'CYCLE_COMPLETED', status: 409 });

    // Cross-project task in batch rolls back t1 completely
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1, tOtherProj],
        priority: 'urgent',
        addLabelIds: [createdLabels[0]!],
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // Hidden le_scope task in batch rolls back t1 cleanly for branchMember
    await expect(
      exec(branchMember.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1, tHidden],
        priority: 'urgent',
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // Checked-out task in batch rolls back ALL tasks atomically
    const { positionId: agentPosId, runId: agentRunId } = await seedAgentAndRun(org.orgId, owner.userId);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task
            SET assignee_position_id = $3,
                checkout_run_id = $4,
                lock_expires_at = now() + interval '15 minutes'
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, tCheckedOut, agentPosId, agentRunId],
      );
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1, tCheckedOut],
        columnId: inProgressCol!.id,
        priority: 'urgent',
        addLabelIds: [createdLabels[0]!],
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT', status: 409 });

    // Target position outside one task's legal entity rolls back whole batch
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1, tHidden],
        assigneePositionId: seatBId,
        priority: 'high',
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_LEGAL_ENTITY', status: 422 });

    // Verify t1 stayed untouched after all aborted attempts
    const t1Mid = (await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: proj })).tasks.find(
      (t) => t.id === t1,
    );
    expect(t1Mid).toMatchObject({ priority: 'none', status: 'todo', labels: [] });

    // >10 labels/task cap rolls back ALL tasks
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId: proj,
      taskId: t1,
      labelIds: createdLabels.slice(0, 10),
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1, t2],
        priority: 'high',
        addLabelIds: [createdLabels[10]!],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_TASK_LABELS_MAX', status: 422 });
    const t2AfterCapFail = (await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: proj })).tasks.find(
      (t) => t.id === t2,
    );
    expect(t2AfterCapFail).toMatchObject({ priority: 'none', labels: [] });

    // Happy path bulk_update: move column, set priority/type/milestone/cycle/assignee, add+remove labels
    const bulkRes = await exec<ProjectTaskBulkUpdateResult>(owner.userId, org.orgId, 'projects.task.bulk_update', {
      projectId: proj,
      taskIds: [t2, t1],
      columnId: inProgressCol!.id,
      priority: 'high',
      issueType: 'bug',
      milestoneId: ms.id,
      cycleId: activeCycle.id,
      assigneePositionId: seatA,
      removeLabelIds: [createdLabels[0]!],
      addLabelIds: [createdLabels[10]!],
    });
    expect(bulkRes.updatedCount).toBe(2);
    expect(bulkRes.taskIds).toEqual([t1, t2].sort());

    const boardAfter = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: proj });
    for (const id of [t1, t2]) {
      const card = boardAfter.tasks.find((t) => t.id === id);
      expect(card).toMatchObject({
        status: 'in_progress',
        columnId: inProgressCol!.id,
        priority: 'high',
        issueType: 'bug',
        milestoneId: ms.id,
        cycleId: activeCycle.id,
        assigneePositionId: seatA,
      });
      expect(card?.labels?.some((l) => l.id === createdLabels[10]!)).toBe(true);
      expect(card?.labels?.some((l) => l.id === createdLabels[0]!)).toBe(false);
    }

    // One summary audit_event recorded
    await withAdmin(async (c) => {
      const audits = await c.query<{ detail: { updatedCount?: number } }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.task.bulk_update' AND outcome = 'ok'`,
        [org.orgId],
      );
      expect(audits.rows).toHaveLength(1);
      expect(audits.rows[0]?.detail.updatedCount).toBe(2);
    });

    // Archived project refuses bulk_update (409 PROJECT_ARCHIVED)
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId: proj });
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: proj,
        taskIds: [t1],
        priority: 'low',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  });

  it('integrates saved views cleanly with offboarding export, PDPL find+erase, member removal cascade, and org_purge', async () => {
    const owner = await newPerson('life-owner');
    const leaver = await newPerson('life-leaver');
    const org = await createOrg(rt, asUser(owner.userId), 'Lifecycle SV Org');
    await inviteAndAccept(owner.userId, org.orgId, leaver.email, leaver.userId, 'member');

    const { projectId: proj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'PDPL Project',
    });

    await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: 'Shared View bob@pdpl.test',
      filters: { bar: { v: 1, all: [{ field: 'search', op: 'contains', value: 'bob@pdpl.test' }] } },
      shared: true,
    });
    await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: '[đã xóa] Shared View',
      filters: {},
      shared: true,
    });
    const { viewId: sameWindowViewId } = await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: 'bob@pdpl.test Shared View',
      filters: {},
      shared: true,
    });
    const { viewId: leaverPrivateViewId } = await exec<ProjectSavedViewSaveResult>(leaver.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: 'Leaver Private Only',
      filters: {},
      shared: false,
    });
    const { viewId: ownerPrivateViewId } = await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: 'Owner Private View',
      filters: {},
      shared: false,
    });

    // Offboarding export includes shared saved views only
    const exportedLines: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_saved_view' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        exportedLines.push(...(batch as ExportBatch).lines);
      },
    );
    const exported = exportedLines.join('\n');
    expect(exported).toContain('Shared View bob@pdpl.test');
    expect(exported).not.toContain(leaverPrivateViewId);
    expect(exported).not.toContain(ownerPrivateViewId);

    // Removing leaver cascades their saved views cleanly via FK
    await rt.execute(
      'kernel.member.remove',
      { userId: leaver.userId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const left = await c.query(`SELECT id FROM ludy_projects.project_saved_view WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        leaverPrivateViewId,
      ]);
      expect(left.rowCount).toBe(0);
    });

    // PDPL find + collision-safe erase
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'bob@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const cols = found.matches.map((m) => m.column);
    expect(cols).toEqual(
      expect.arrayContaining(['ludy_projects.project_saved_view.name', 'ludy_projects.project_saved_view.filters']),
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'bob@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    await withAdmin(async (c) => {
      const checkRow = await c.query<{ name: string; filters: { bar?: { all?: Array<{ value?: string }> } } }>(
        `SELECT name, filters FROM ludy_projects.project_saved_view WHERE org_id = $1 AND id = $2`,
        [org.orgId, sameWindowViewId],
      );
      expect(checkRow.rows[0]?.name).toBe(`[đã xóa] Shared View ${sameWindowViewId.slice(-8)}`);
      const redactedText = await c.query<{ name: string; filters: string }>(
        `SELECT name, filters::text AS filters FROM ludy_projects.project_saved_view WHERE org_id = $1 AND name LIKE 'Shared View%'`,
        [org.orgId],
      );
      expect(redactedText.rows[0]?.name).not.toContain('bob@pdpl.test');
      expect(redactedText.rows[0]?.filters).not.toContain('bob@pdpl.test');
    });

    // org_purge deletes all remaining project_saved_view rows cleanly before project & tenant_member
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
      const cnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_saved_view WHERE org_id = $1`,
        [org.orgId],
      );
      expect(cnt.rows[0]?.n).toBe(0);
    });
  });

  it('supports table and calendar saved view modes, rejects invalid modes, and enforces org and project visibility RLS (#8917)', async () => {
    const ownerA = await newPerson('w19c-owner-a');
    const memberA = await newPerson('w19c-member-a');
    const outsiderA = await newPerson('w19c-outsider-a');
    const ownerB = await newPerson('w19c-owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Wave 19C Org A');
    await inviteAndAccept(ownerA.userId, orgA.orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId, 'member');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Wave 19C Org B');

    const { projectId: projPublic } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Public Delivery',
    });
    const { projectId: privProj } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Private Delivery',
      visibility: 'private',
    });

    // Create shared 'table' and private 'calendar' saved views in public project
    const createdTable = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      projectId: projPublic,
      name: 'Table Grid',
      viewMode: 'table',
      filters: { priority: 'high' },
      sort: { field: 'due', dir: 'asc' },
      shared: true,
    });
    expect(createdTable.view).toMatchObject({ name: 'Table Grid', viewMode: 'table', shared: true });

    const createdCalendar = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      projectId: projPublic,
      name: 'Personal Calendar',
      viewMode: 'calendar',
      filters: { includeCancelled: false },
      shared: false,
    });
    expect(createdCalendar.view).toMatchObject({ name: 'Personal Calendar', viewMode: 'calendar', shared: false });

    // List round-trips both modes for owner; member sees shared 'table' only; other org sees none under RLS
    const ownerList = await query<ProjectSavedViewListResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.list', {
      projectId: projPublic,
    });
    expect(ownerList.views.find((v) => v.id === createdTable.viewId)?.viewMode).toBe('table');
    expect(ownerList.views.find((v) => v.id === createdCalendar.viewId)?.viewMode).toBe('calendar');

    const memberList = await query<ProjectSavedViewListResult>(memberA.userId, orgA.orgId, 'projects.saved_view.list', {
      projectId: projPublic,
    });
    expect(memberList.views.find((v) => v.id === createdTable.viewId)?.viewMode).toBe('table');
    expect(memberList.views.some((v) => v.id === createdCalendar.viewId)).toBe(false);

    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.saved_view.list', { projectId: projPublic }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Update view_mode between 'table' and 'calendar'
    const updatedToCalendar = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      viewId: createdTable.viewId,
      projectId: projPublic,
      viewMode: 'calendar',
      filters: { priority: 'urgent' },
    });
    expect(updatedToCalendar.view.viewMode).toBe('calendar');

    const updatedToTable = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      viewId: createdCalendar.viewId,
      projectId: projPublic,
      viewMode: 'table',
      filters: {},
    });
    expect(updatedToTable.view.viewMode).toBe('table');

    const afterUpdateList = await query<ProjectSavedViewListResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.list', {
      projectId: projPublic,
    });
    expect(afterUpdateList.views.find((v) => v.id === createdTable.viewId)?.viewMode).toBe('calendar');
    expect(afterUpdateList.views.find((v) => v.id === createdCalendar.viewId)?.viewMode).toBe('table');

    // Private project visibility RLS isolates 'table' and 'calendar' views from uninvited org members
    const privTable = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      projectId: privProj,
      name: 'Private Table',
      viewMode: 'table',
      filters: {},
      shared: true,
    });
    const privCalendar = await exec<ProjectSavedViewSaveResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
      projectId: privProj,
      name: 'Private Calendar',
      viewMode: 'calendar',
      filters: {},
      shared: false,
    });
    const ownerPrivList = await query<ProjectSavedViewListResult>(ownerA.userId, orgA.orgId, 'projects.saved_view.list', {
      projectId: privProj,
    });
    expect(ownerPrivList.views.find((v) => v.id === privTable.viewId)?.viewMode).toBe('table');
    expect(ownerPrivList.views.find((v) => v.id === privCalendar.viewId)?.viewMode).toBe('calendar');

    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.saved_view.list', { projectId: privProj }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(outsiderA.userId, orgA.orgId, 'projects.saved_view.save', {
        projectId: privProj,
        name: 'Outsider Table',
        viewMode: 'table',
        filters: {},
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(outsiderA.userId, orgA.orgId, 'projects.saved_view.save', {
        viewId: privTable.viewId,
        viewMode: 'calendar',
        filters: {},
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_NOT_FOUND', status: 404 });

    // Invalid view_mode rejected by contract validation (422) on both create and update
    await expect(
      exec(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
        projectId: projPublic,
        name: 'Invalid Mode Create',
        viewMode: 'kanban',
        filters: {},
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      exec(ownerA.userId, orgA.orgId, 'projects.saved_view.save', {
        viewId: createdTable.viewId,
        viewMode: 'kanban',
        filters: {},
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Invalid view_mode rejected by PostgreSQL CHECK constraint directly (SQLSTATE 23514)
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_saved_view (org_id, project_id, user_id, name, view_mode, filters)
           VALUES ($1, $2, $3, 'Bad SQL Mode', 'kanban', '{}'::jsonb)`,
          [orgA.orgId, projPublic, ownerA.userId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'project_saved_view_view_mode_check' });

    await expect(
      withAdmin((c) =>
        c.query(`UPDATE ludy_projects.project_saved_view SET view_mode = 'kanban' WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          createdTable.viewId,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'project_saved_view_view_mode_check' });
  });
});
