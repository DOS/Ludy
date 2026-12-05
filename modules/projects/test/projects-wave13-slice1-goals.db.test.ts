// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 13 Slice 1 (#6619, parent #6617, ADR-0066):
//   1) Org toggle projects_goals_enabled defaults OFF, guarded by trigger for owner/admin only
//   2) Standalone Goals CRUD, progress modes (auto_tasks, auto_milestones, manual), overlapping deduplication
//   3) Project header & milestone goal alignment badges + project_owner_write_allowed link/unlink RBAC
//   4) #2604 private project isolation (never leaking hidden private links or task/milestone counts)
//   5) HR contract bridge via ctx.query('hr.okr.alignment_options', ...) with standalone fallback when HR is OFF
//   6) Lifecycle: org export, PDPL find/erase on title & description, member removal ON DELETE SET NULL, org_purge
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  zHrOkrAlignmentOptionsAsk,
  type HrOkrAlignmentOptionsResult,
  type ProjectBoard,
  type ProjectDetail,
  type ProjectGoalDeleteResult,
  type ProjectGoalLinkResult,
  type ProjectGoalListResult,
  type ProjectGoalMutateResult,
  type ProjectGoalUnlinkResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestonesListResult,
  type ProjectSettingsResult,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery, mintContextToken, Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Pro Wave 13 Slice 1: Unified Goals / OKR Bridge & Org Toggle (#6619)', () => {
  const dbName = `ludy_test_proj_w13_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;
  let bridgeRt: Runtime;
  let workerRt: Runtime;

  const mockHrObjId = '01900000-0000-7000-8000-000000001001';
  const mockHrKrId = '01900000-0000-7000-8000-000000001002';
  const mockHiddenHrObjId = '01900000-0000-7000-8000-000000001003';
  const mockOtherHrObjId = '01900000-0000-7000-8000-000000001004';
  const mockOtherHrKrId = '01900000-0000-7000-8000-000000001005';
  let bridgeRestrictedActorId = '';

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w13-s1.test`;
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

  const exec = <T>(runtime: Runtime, userId: string, orgId: string, command: string, input: unknown) =>
    runtime.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(runtime: Runtime, userId: string, orgId: string, name: string, input: unknown = {}) =>
    runtime.query<T>(name, input, { actor: asUser(userId), orgId });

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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w13-s1-app-pw', ludy_worker: 'proj-w13-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w13-s1-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w13-s1-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);

    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const mockHrAlignmentQuery = defineQuery({
      name: 'hr.okr.alignment_options',
      input: zHrOkrAlignmentOptionsAsk,
      access: ['owner', 'admin', 'member'],
      handler: async (ctx): Promise<HrOkrAlignmentOptionsResult> => {
        const isRestrictedCaller = ctx.actor.type === 'user' && ctx.actor.userId === bridgeRestrictedActorId;
        const companyObjective = {
          id: mockHrObjId,
          title: 'Launch Vietnamese Enterprise Suite',
          quarter: '2027-Q2',
          scope: 'company' as const,
          status: 'active' as const,
          progressPct: '45',
          keyResults: [
            {
              id: mockHrKrId,
              objectiveId: mockHrObjId,
              title: 'Close 25 enterprise pilot teams',
              progressPct: '45',
              targetValue: '25',
              currentValue: '11.25',
              unit: 'teams',
            },
          ],
        };
        const hiddenDeptObjective = {
          id: mockHiddenHrObjId,
          title: 'Confidential Executive Reorg',
          quarter: '2027-Q2',
          scope: 'department' as const,
          status: 'active' as const,
          progressPct: '60',
          keyResults: [],
        };
        const otherObjective = {
          id: mockOtherHrObjId,
          title: 'Grow Partner Channel',
          quarter: '2027-Q2',
          scope: 'company' as const,
          status: 'active' as const,
          progressPct: '20',
          keyResults: [
            {
              id: mockOtherHrKrId,
              objectiveId: mockOtherHrObjId,
              title: 'Sign 10 accounting partners',
              progressPct: '20',
              targetValue: '10',
              currentValue: '2',
              unit: 'partners',
            },
          ],
        };
        return {
          available: true,
          objectives: isRestrictedCaller ? [otherObjective] : [companyObjective, hiddenDeptObjective, otherObjective],
        };
      },
    });

    bridgeRt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries, mockHrAlignmentQuery],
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

  it('defaults projects_goals_enabled OFF, enforces toggle trigger guard, runs standalone rollups, and isolates private projects (#2604)', async () => {
    const owner = await newPerson('w13-owner');
    const admin = await newPerson('w13-admin');
    const memberA = await newPerson('w13-member-a');
    const memberB = await newPerson('w13-member-b');
    const viewer = await newPerson('w13-viewer');

    const org = await createOrg(rt, asUser(owner.userId), 'Wave 13 Goals Org');
    await inviteAndAccept(owner.userId, org.orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, org.orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, memberB.email, memberB.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    // 1. Default OFF + non-admin toggle denial
    const initialSettings = await query<ProjectSettingsResult>(rt, viewer.userId, org.orgId, 'projects.settings.get');
    expect(initialSettings).toEqual({ goalsEnabled: false, canToggle: false });

    const offList = await query<ProjectGoalListResult>(rt, owner.userId, org.orgId, 'projects.goal.list');
    expect(offList.goalsEnabled).toBe(false);
    expect(offList.canToggleGoals).toBe(true);
    expect(offList.goals).toEqual([]);

    await expect(
      exec(rt, memberA.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(rt, owner.userId, org.orgId, 'projects.goal.create', { title: 'Goal before toggle' }),
    ).rejects.toMatchObject({ code: 'PROJECTS_GOALS_DISABLED', status: 409 });

    // 1b. Unsealed raw set_config returns rowCount 0 under ludy_kernel.tenant RLS;
    // sealed member user context and worker system context both trip tenant_projects_goals_enabled_guard() (42501).
    const tokenKey = process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '';
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query(`SELECT set_config('ludy.org_id', $1, true)`, [org.orgId]);
      await appClient.query(`SELECT set_config('ludy.actor', 'user', true)`);
      await appClient.query(`SELECT set_config('ludy.user_id', $1, true)`, [memberA.userId]);
      const unsealed = await appClient.query(
        `UPDATE ludy_kernel.tenant SET projects_goals_enabled = true WHERE org_id = $1`,
        [org.orgId],
      );
      expect(unsealed.rowCount).toBe(0);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      const memberToken = mintContextToken(tokenKey, {
        userId: memberA.userId,
        orgId: org.orgId,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await appClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [org.orgId, memberToken]);
      await expect(
        appClient.query(`UPDATE ludy_kernel.tenant SET projects_goals_enabled = true WHERE org_id = $1`, [org.orgId]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/PROJECTS_GOALS_TOGGLE_FORBIDDEN/) });
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.query('ROLLBACK').catch(() => undefined);
      appClient.release();
    }

    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [org.orgId]);
      await expect(
        workerClient.query(`UPDATE ludy_kernel.tenant SET projects_goals_enabled = true WHERE org_id = $1`, [org.orgId]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/PROJECTS_GOALS_TOGGLE_FORBIDDEN/) });
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.query('ROLLBACK').catch(() => undefined);
      workerClient.release();
    }

    await withAdmin(async (c) => {
      const checkRow = await c.query<{ projects_goals_enabled: boolean }>(
        `SELECT projects_goals_enabled FROM ludy_kernel.tenant WHERE org_id = $1`,
        [org.orgId],
      );
      expect(checkRow.rows[0]?.projects_goals_enabled).toBe(false);
    });

    // 2. Owner enables Goals
    const toggled = await exec<ProjectSettingsResult>(rt, owner.userId, org.orgId, 'projects.settings.goals_toggle', {
      enabled: true,
    });
    expect(toggled).toEqual({ goalsEnabled: true, canToggle: true });

    // Standalone mode: HR module not registered -> creating with HR OKR ID fails cleanly, standalone creation succeeds
    await expect(
      exec(rt, owner.userId, org.orgId, 'projects.goal.create', {
        title: 'Cannot attach missing HR OKR',
        hrOkrObjectiveId: mockHrObjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OFF', status: 409 });

    // Create Org Project (memberA owns it), Private Project (owner owns it, memberA invited), and Hidden Private Project (owner only)
    const { projectId: orgProjId } = await exec<{ projectId: string }>(rt, owner.userId, org.orgId, 'projects.project.create', {
      name: 'Org Delivery Project',
      ownerUserId: memberA.userId,
    });
    const { projectId: privProjId } = await exec<{ projectId: string }>(rt, owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret Alpha Project',
      visibility: 'private',
      memberUserIds: [memberA.userId],
    });

    // Milestones on Org Project (1 completed, 1 open, 1 archived)
    const { milestone: msDone } = await exec<ProjectMilestoneMutateResult>(rt, memberA.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'M1 Done',
    });
    const msDoneId = msDone.id;
    await exec(rt, memberA.userId, org.orgId, 'projects.milestone.update', {
      projectId: orgProjId,
      milestoneId: msDoneId,
      status: 'completed',
    });
    const { milestone: msOpen } = await exec<ProjectMilestoneMutateResult>(rt, memberA.userId, org.orgId, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'M2 Open',
    });
    const msOpenId = msOpen.id;
    const { milestone: msArchived } = await exec<ProjectMilestoneMutateResult>(
      rt,
      memberA.userId,
      org.orgId,
      'projects.milestone.create',
      { projectId: orgProjId, name: 'M3 Archived' },
    );
    const msArchivedId = msArchived.id;
    await exec(rt, memberA.userId, org.orgId, 'projects.milestone.update', {
      projectId: orgProjId,
      milestoneId: msArchivedId,
      status: 'archived',
    });

    // Tasks on Org Project: 2 done, 1 open, 1 cancelled (plus milestone assignment on 2 of them)
    const orgTask1 = await exec<{ taskId: string }>(rt, memberA.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Org Done Task 1',
      assigneePositionId: null,
      milestoneId: msDoneId,
    });
    const orgTask2 = await exec<{ taskId: string }>(rt, memberA.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Org Done Task 2',
      assigneePositionId: null,
    });
    await exec(rt, memberA.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Org Open Task 3',
      assigneePositionId: null,
      milestoneId: msOpenId,
    });
    const orgCancelledTask = await exec<{ taskId: string }>(rt, memberA.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Org Cancelled Task',
      assigneePositionId: null,
    });
    await exec(rt, memberA.userId, org.orgId, 'kernel.task.set_status', { id: orgTask1.taskId, status: 'done' });
    await exec(rt, memberA.userId, org.orgId, 'kernel.task.set_status', { id: orgTask2.taskId, status: 'done' });
    await exec(rt, memberA.userId, org.orgId, 'kernel.task.set_status', { id: orgCancelledTask.taskId, status: 'cancelled' });

    // Tasks on Private Project (hidden from memberB): 0 done, 3 open
    for (let i = 1; i <= 3; i += 1) {
      await exec(rt, owner.userId, org.orgId, 'projects.task.create', {
        projectId: privProjId,
        title: `Private Open Task ${i}`,
        assigneePositionId: null,
      });
    }

    // 3. Create 3 goals (auto_tasks, auto_milestones, manual)
    const { goalId: autoTasksGoalId } = await exec<ProjectGoalMutateResult>(rt, owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Ship Enterprise Goals Q2',
      quarter: '2027-Q2',
      progressMode: 'auto_tasks',
      ownerUserId: memberA.userId,
    });
    const { goalId: autoMsGoalId } = await exec<ProjectGoalMutateResult>(rt, memberA.userId, org.orgId, 'projects.goal.create', {
      title: 'Milestone Rollout Goal',
      quarter: '2027-Q2',
      progressMode: 'auto_milestones',
    });
    const { goalId: manualGoalId } = await exec<ProjectGoalMutateResult>(rt, owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Manual KPI Goal',
      progressMode: 'manual',
      manualProgressPct: '42.5',
    });

    // Viewer and uninvolved memberB cannot edit/delete owner's goal or link memberA's project
    await expect(
      exec(rt, viewer.userId, org.orgId, 'projects.goal.create', { title: 'Viewer Goal' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(rt, memberB.userId, org.orgId, 'projects.goal.update', { goalId: autoTasksGoalId, title: 'Hijack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(rt, memberB.userId, org.orgId, 'projects.goal.link', { goalId: autoTasksGoalId, projectId: orgProjId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-creator memberA (assigned as owner_user_id by org owner) can edit goal fields
    // and echo unchanged ownerUserId, but gets a controlled 403 FORBIDDEN on reassignment (never SQL 42501 / 500)
    await expect(
      exec(rt, memberA.userId, org.orgId, 'projects.goal.update', {
        goalId: autoTasksGoalId,
        ownerUserId: memberB.userId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(rt, memberA.userId, org.orgId, 'projects.goal.update', {
        goalId: autoTasksGoalId,
        ownerUserId: null,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const memberAEdited = await exec<ProjectGoalMutateResult>(rt, memberA.userId, org.orgId, 'projects.goal.update', {
      goalId: autoTasksGoalId,
      title: 'Ship Enterprise Goals Q2 (Member Edit)',
      description: 'Updated permitted fields by assigned member owner',
      ownerUserId: memberA.userId,
    });
    expect(memberAEdited.goal.title).toBe('Ship Enterprise Goals Q2 (Member Edit)');
    expect(memberAEdited.goal.ownerUserId).toBe(memberA.userId);
    expect(memberAEdited.goal.canEdit).toBe(true);
    expect(memberAEdited.goal.canReassignOwner).toBe(false);

    // Creator memberA on autoMsGoalId has canReassignOwner: true and can assign/unassign owner cleanly
    const memberAList = await query<ProjectGoalListResult>(rt, memberA.userId, org.orgId, 'projects.goal.list');
    expect(memberAList.goals.find((g) => g.id === autoTasksGoalId)?.canReassignOwner).toBe(false);
    expect(memberAList.goals.find((g) => g.id === autoMsGoalId)?.canReassignOwner).toBe(true);
    const reassignedByCreator = await exec<ProjectGoalMutateResult>(rt, memberA.userId, org.orgId, 'projects.goal.update', {
      goalId: autoMsGoalId,
      ownerUserId: memberA.userId,
    });
    expect(reassignedByCreator.goal.ownerUserId).toBe(memberA.userId);

    // Link Org Project + Private Project + Milestone msDoneId (test deduplication when both project & milestone linked!)
    const l1 = await exec<ProjectGoalLinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.link', {
      goalId: autoTasksGoalId,
      projectId: orgProjId,
    });
    await exec<ProjectGoalLinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.link', {
      goalId: autoTasksGoalId,
      projectId: orgProjId,
      milestoneId: msDoneId,
    });
    // Only project owner/admin can link privProjId (memberA is invited member, not owner -> rejected!)
    await expect(
      exec(rt, memberA.userId, org.orgId, 'projects.goal.link', { goalId: autoTasksGoalId, projectId: privProjId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner links privProjId
    const lPriv = await exec<ProjectGoalLinkResult>(rt, owner.userId, org.orgId, 'projects.goal.link', {
      goalId: autoTasksGoalId,
      projectId: privProjId,
    });
    // Auto milestones goal linked to orgProjId
    await exec<ProjectGoalLinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.link', {
      goalId: autoMsGoalId,
      projectId: orgProjId,
    });
    // Also link msDoneId to autoMsGoalId directly to check badge on milestone & deduplication
    const lMs = await exec<ProjectGoalLinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.link', {
      goalId: autoMsGoalId,
      projectId: orgProjId,
      milestoneId: msDoneId,
    });

    // Owner sees BOTH Org (2/3 active tasks) + Private (0/3 tasks) = 2/6 = 33.33% (cancelled excluded, no double count for msDoneId!)
    const ownerList = await query<ProjectGoalListResult>(rt, owner.userId, org.orgId, 'projects.goal.list');
    const ownerAutoTasks = ownerList.goals.find((g) => g.id === autoTasksGoalId)!;
    expect(ownerAutoTasks.visibleDoneCount).toBe(2);
    expect(ownerAutoTasks.visibleTotalCount).toBe(6);
    expect(ownerAutoTasks.computedProgressPct).toBe('33.33');
    expect(ownerAutoTasks.links.map((l) => l.projectName).sort()).toEqual([
      'Org Delivery Project',
      'Org Delivery Project',
      'Secret Alpha Project',
    ]);

    const ownerAutoMs = ownerList.goals.find((g) => g.id === autoMsGoalId)!;
    // 1 completed + 1 open (1 archived ignored, no duplicate counting for explicit msDoneId link) = 1/2 = 50%
    expect(ownerAutoMs.visibleDoneCount).toBe(1);
    expect(ownerAutoMs.visibleTotalCount).toBe(2);
    expect(ownerAutoMs.computedProgressPct).toBe('50');

    const ownerManual = ownerList.goals.find((g) => g.id === manualGoalId)!;
    expect(ownerManual.computedProgressPct).toBe('42.5');

    // #2604 Uninvited memberB sees ONLY Org Project link (2/3 = 66.67%) and ZERO trace of Secret Alpha Project!
    const memberBList = await query<ProjectGoalListResult>(rt, memberB.userId, org.orgId, 'projects.goal.list');
    const memberBAutoTasks = memberBList.goals.find((g) => g.id === autoTasksGoalId)!;
    expect(memberBAutoTasks.visibleDoneCount).toBe(2);
    expect(memberBAutoTasks.visibleTotalCount).toBe(3);
    expect(memberBAutoTasks.computedProgressPct).toBe('66.67');
    expect(memberBAutoTasks.links.every((l) => l.projectId === orgProjId)).toBe(true);

    const adminList = await query<ProjectGoalListResult>(rt, admin.userId, org.orgId, 'projects.goal.list');
    const adminAutoTasks = adminList.goals.find((g) => g.id === autoTasksGoalId)!;
    expect(adminAutoTasks.links.every((l) => l.canUnlink)).toBe(true);

    // memberA owns orgProjId (canUnlink: true), does NOT own privProjId (canUnlink: false & unlink -> 403 FORBIDDEN)
    const memberAListForUnlink = await query<ProjectGoalListResult>(rt, memberA.userId, org.orgId, 'projects.goal.list');
    const memberAAutoTasks = memberAListForUnlink.goals.find((g) => g.id === autoTasksGoalId)!;
    expect(memberAAutoTasks.links.find((l) => l.projectId === orgProjId)?.canUnlink).toBe(true);
    expect(memberAAutoTasks.links.find((l) => l.projectId === privProjId)?.canUnlink).toBe(false);
    await expect(
      exec(rt, memberA.userId, org.orgId, 'projects.goal.unlink', { linkId: lPriv.linkId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Filtering by hidden private project returns empty to memberB
    const memberBPrivFilter = await query<ProjectGoalListResult>(rt, memberB.userId, org.orgId, 'projects.goal.list', {
      projectId: privProjId,
    });
    expect(memberBPrivFilter.goals).toEqual([]);

    // Project detail, board, and milestone.list expose goal badges cleanly when ON
    const detail = await query<ProjectDetail>(rt, memberA.userId, org.orgId, 'projects.project.get', { id: orgProjId });
    expect(detail.goals?.map((g) => g.id).sort()).toEqual([autoMsGoalId, autoTasksGoalId].sort());

    const board = await query<ProjectBoard>(rt, memberA.userId, org.orgId, 'projects.board', { projectId: orgProjId });
    expect(board.goalsEnabled).toBe(true);
    const msDoneBoard = board.milestones?.find((m) => m.id === msDoneId);
    expect(msDoneBoard?.goals?.map((g) => g.id).sort()).toEqual([autoMsGoalId, autoTasksGoalId].sort());

    const msList = await query<ProjectMilestonesListResult>(rt, memberA.userId, org.orgId, 'projects.milestone.list', {
      projectId: orgProjId,
    });
    expect(msList.milestones.find((m) => m.id === msDoneId)?.goals?.length).toBe(2);

    // Unlink cleanly via both linkId and composite tuple
    const unlinkedMs = await exec<ProjectGoalUnlinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.unlink', {
      linkId: lMs.linkId,
    });
    expect(unlinkedMs.milestoneId).toBe(msDoneId);

    const unlinkedProj = await exec<ProjectGoalUnlinkResult>(rt, memberA.userId, org.orgId, 'projects.goal.unlink', {
      goalId: autoTasksGoalId,
      projectId: orgProjId,
      milestoneId: null,
    });
    expect(unlinkedProj.linkId).toBe(l1.linkId);

    // Archiving a goal sets canUnlink: false and server rejects unlink on archived goal (409 PROJECT_GOAL_ARCHIVED)
    await exec<ProjectGoalMutateResult>(rt, owner.userId, org.orgId, 'projects.goal.update', {
      goalId: autoTasksGoalId,
      status: 'archived',
    });
    const archivedView = await query<ProjectGoalListResult>(rt, owner.userId, org.orgId, 'projects.goal.list', {
      includeArchived: true,
    });
    expect(archivedView.goals.find((g) => g.id === autoTasksGoalId)?.links.every((l) => !l.canUnlink)).toBe(true);
    await expect(
      exec(rt, owner.userId, org.orgId, 'projects.goal.unlink', { linkId: lPriv.linkId }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_ARCHIVED', status: 409 });

    // Delete goal removes goal and cascades remaining links cleanly
    const deleted = await exec<ProjectGoalDeleteResult>(rt, owner.userId, org.orgId, 'projects.goal.delete', {
      goalId: manualGoalId,
    });
    expect(deleted.goalId).toBe(manualGoalId);
  });

  it('validates & hydrates optional HR OKR bridge via ctx.query("hr.okr.alignment_options") with RLS masking', async () => {
    const owner = await newPerson('w13-hr-owner');
    const staff = await newPerson('w13-hr-staff');
    const org = await createOrg(bridgeRt, asUser(owner.userId), 'Wave 13 HR Bridge Org');
    await inviteAndAccept(owner.userId, org.orgId, staff.email, staff.userId, 'member');
    bridgeRestrictedActorId = staff.userId;

    await exec<ProjectSettingsResult>(bridgeRt, owner.userId, org.orgId, 'projects.settings.goals_toggle', {
      enabled: true,
    });

    // Rejects HR key result that does not belong to objective
    await expect(
      exec(bridgeRt, owner.userId, org.orgId, 'projects.goal.create', {
        title: 'Mismatched HR bridge',
        hrOkrObjectiveId: mockHrObjId,
        hrOkrKeyResultId: mockOtherHrKrId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OKR_MISMATCH', status: 422 });

    // Rejects unknown HR OKR
    await expect(
      exec(bridgeRt, owner.userId, org.orgId, 'projects.goal.create', {
        title: 'Unknown HR bridge',
        hrOkrObjectiveId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OKR_NOT_FOUND', status: 404 });

    // Valid company objective + key result succeeds and resolves metadata for owner
    const { goalId: bridgedGoalId } = await exec<ProjectGoalMutateResult>(bridgeRt, owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Linked Enterprise Pilot Goal',
      hrOkrObjectiveId: mockHrObjId,
      hrOkrKeyResultId: mockHrKrId,
    });

    // Hidden HR department objective attached by owner is hydrated for owner but masked for restricted staff
    const { goalId: restrictedBridgedId } = await exec<ProjectGoalMutateResult>(bridgeRt, owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Restricted Dept Bridge Goal',
      hrOkrObjectiveId: mockHiddenHrObjId,
    });

    const ownerList = await query<ProjectGoalListResult>(bridgeRt, owner.userId, org.orgId, 'projects.goal.list', {
      includeHrOptions: true,
    });
    expect(ownerList.hrAvailable).toBe(true);
    expect(ownerList.hrOkrOptions.length).toBe(3);
    expect(ownerList.goals.find((g) => g.id === bridgedGoalId)?.hrAlignment).toMatchObject({
      accessible: true,
      objectiveTitle: 'Launch Vietnamese Enterprise Suite',
      keyResultTitle: 'Close 25 enterprise pilot teams',
      keyResultProgressPct: '45',
    });

    const staffList = await query<ProjectGoalListResult>(bridgeRt, staff.userId, org.orgId, 'projects.goal.list');
    const staffMasked = staffList.goals.find((g) => g.id === restrictedBridgedId)?.hrAlignment;
    expect(staffMasked).toEqual({
      objectiveId: mockHiddenHrObjId,
      keyResultId: null,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    });
  });

  it('supports org export, PDPL find/erase on title & description, member removal SET NULL, and org_purge', async () => {
    const owner = await newPerson('w13-life-owner');
    const leaver = await newPerson('w13-life-leaver');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 13 Lifecycle Org');
    await inviteAndAccept(owner.userId, org.orgId, leaver.email, leaver.userId, 'member');

    await exec<ProjectSettingsResult>(rt, owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });
    const { projectId } = await exec<{ projectId: string }>(rt, owner.userId, org.orgId, 'projects.project.create', {
      name: 'Lifecycle Goal Project',
    });

    const { goalId } = await exec<ProjectGoalMutateResult>(rt, leaver.userId, org.orgId, 'projects.goal.create', {
      title: 'Goal for leaver@pdpl.test',
      description: 'Coordinate with leaver@pdpl.test on launch',
      ownerUserId: leaver.userId,
    });
    const { linkId } = await exec<ProjectGoalLinkResult>(rt, owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId,
    });

    // Org export covers both project_goal and project_goal_link
    const exportedGoals: string[] = [];
    const exportedLinks: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_goal' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        exportedGoals.push(...(batch as ExportBatch).lines);
      },
    );
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_goal_link' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        exportedLinks.push(...(batch as ExportBatch).lines);
      },
    );
    expect(exportedGoals.join('\n')).toContain(goalId);
    expect(exportedLinks.join('\n')).toContain(linkId);

    // Member removal clears owner_user_id and created_by cleanly without deleting the goal
    await rt.execute(
      'kernel.member.remove',
      { userId: leaver.userId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const row = await c.query<{ owner_user_id: string | null; created_by: string | null }>(
        `SELECT owner_user_id, created_by FROM ludy_projects.project_goal WHERE org_id = $1 AND id = $2`,
        [org.orgId, goalId],
      );
      expect(row.rows[0]).toEqual({ owner_user_id: null, created_by: null });
    });

    // PDPL find + erase redacts title & description
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'leaver@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toEqual(
      expect.arrayContaining(['ludy_projects.project_goal.title', 'ludy_projects.project_goal.description']),
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'leaver@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const redacted = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_projects.project_goal WHERE org_id = $1 AND id = $2`,
        [org.orgId, goalId],
      );
      expect(redacted.rows[0]?.title).not.toContain('leaver@pdpl.test');
      expect(redacted.rows[0]?.description).not.toContain('leaver@pdpl.test');
    });

    // org_purge deletes project_goal_link then project_goal cleanly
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
      const linkLeft = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_goal_link WHERE org_id = $1`,
        [org.orgId],
      );
      const goalLeft = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_goal WHERE org_id = $1`,
        [org.orgId],
      );
      expect(linkLeft.rows[0]?.n).toBe(0);
      expect(goalLeft.rows[0]?.n).toBe(0);
    });
  });
});
