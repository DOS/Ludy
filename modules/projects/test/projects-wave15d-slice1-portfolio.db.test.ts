// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15D Slice 1 (#7213, Refs #7212):
//   1) projects.project.list: batched aligned Goal badges, deduplication, goalId filter, OFF safety, and #2604 RLS isolation
//   2) computeGoalRollupsAndViews: per-link doneCount, totalCount, overdueCount, progressPct (decimal.js) for tasks & milestones
//   3) projects.board: goalId filter (project-level vs milestone-level vs unlinked/OFF)
//   4) projects.weekly_status_source: deterministic aligned Goals summary when projects_goals_enabled is ON vs OFF
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBoard,
  ProjectGoalLinkResult,
  ProjectGoalListResult,
  ProjectGoalMutateResult,
  ProjectListResult,
  ProjectMilestoneMutateResult,
  ProjectSettingsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectWeeklyStatusSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Pro Wave 15D Slice 1: Goal Portfolio Visibility & Per-Link Breakdown (#7213)', () => {
  const dbName = `ludy_test_proj_w15d_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15d-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15d-s1-app-pw', ludy_worker: 'proj-w15d-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15d-s1-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, projectsManifest.tables], stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('batches aligned Goal badges on project list, filters by goalId, respects OFF state and private RLS', async () => {
    const owner = await newPerson('owner-port');
    const outsider = await newPerson('member-out');
    const org = await createOrg(db, {
      name: 'Portfolio Co',
      slug: `portfolio-co-${randomUUID().slice(0, 6)}`,
      ownerUserId: owner.userId,
    });
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const projA = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Alpha Launch',
      visibility: 'org',
    });
    const projB = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Beta Ops',
      visibility: 'org',
    });
    const projPrivate = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret M&A',
      visibility: 'private',
    });

    // When goals are OFF: no goals property on summaries, goalId filter returns empty safely.
    const listOff = await query<ProjectListResult>(owner.userId, org.orgId, 'projects.project.list', {});
    expect(listOff.goalsEnabled).toBe(false);
    expect(listOff.projects.every((p) => p.goals === undefined)).toBe(true);

    const listOffFiltered = await query<ProjectListResult>(owner.userId, org.orgId, 'projects.project.list', {
      goalId: randomUUID(),
    });
    expect(listOffFiltered.goalsEnabled).toBe(false);
    expect(listOffFiltered.projects).toEqual([]);

    // Turn Goals ON.
    const toggled = await exec<ProjectSettingsResult>(owner.userId, org.orgId, 'projects.settings.goals_toggle', {
      enabled: true,
    });
    expect(toggled.goalsEnabled).toBe(true);

    const goal1 = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Grow Enterprise ARR',
      quarter: '2027-Q2',
      progressMode: 'auto_tasks',
    });
    const goalArchived = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Old Archived Goal',
      quarter: '2026-Q1',
      status: 'active',
    });

    const msA = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: projA.id,
      name: 'Phase 1',
    });

    // Link goal1 to both projA (whole project) and msA (milestone of projA), plus projPrivate.
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: goal1.goalId,
      projectId: projA.id,
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: goal1.goalId,
      projectId: projA.id,
      milestoneId: msA.milestone.id,
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: goal1.goalId,
      projectId: projPrivate.id,
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: goalArchived.goalId,
      projectId: projB.id,
    });
    await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.update', {
      goalId: goalArchived.goalId,
      status: 'archived',
    });

    const listOn = await query<ProjectListResult>(owner.userId, org.orgId, 'projects.project.list', {});
    expect(listOn.goalsEnabled).toBe(true);
    const summaryA = listOn.projects.find((p) => p.id === projA.id);
    const summaryB = listOn.projects.find((p) => p.id === projB.id);
    // Deduplicated to 1 badge for goal1 even though linked at both project & milestone level.
    expect(summaryA?.goals?.map((g) => g.id)).toEqual([goal1.goalId]);
    // Archived goal is excluded from active badge list.
    expect(summaryB?.goals).toEqual([]);

    // Owner filtering by goal1 sees projA and projPrivate, not projB.
    const ownerFiltered = await query<ProjectListResult>(owner.userId, org.orgId, 'projects.project.list', {
      goalId: goal1.goalId,
    });
    expect(ownerFiltered.projects.map((p) => p.id).sort()).toEqual([projA.id, projPrivate.id].sort());

    // Outsider member filtering by goal1 sees only projA (private project hidden by RLS).
    const outsiderFiltered = await query<ProjectListResult>(outsider.userId, org.orgId, 'projects.project.list', {
      goalId: goal1.goalId,
    });
    expect(outsiderFiltered.projects.map((p) => p.id)).toEqual([projA.id]);
  });

  it('computes per-link doneCount, totalCount, overdueCount, and decimal progressPct for tasks and milestones', async () => {
    const owner = await newPerson('owner-brk');
    const org = await createOrg(db, {
      name: 'Breakdown Co',
      slug: `breakdown-co-${randomUUID().slice(0, 6)}`,
      ownerUserId: owner.userId,
    });
    await exec<ProjectSettingsResult>(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const proj = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Delivery Project',
    });
    const ms1 = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: proj.id,
      name: 'M1 Overdue',
      targetOn: '2020-01-15',
    });
    const ms2 = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: proj.id,
      name: 'M2 Done',
      targetOn: '2020-01-10',
    });
    await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.update', {
      projectId: proj.id,
      milestoneId: ms2.milestone.id,
      status: 'completed',
    });

    const pastIso = '2020-01-01T00:00:00.000Z';
    const futureIso = '2099-01-01T00:00:00.000Z';

    // 3 non-cancelled tasks in ms1: 1 done (past due -> NOT overdue), 1 todo past due (overdue), 1 todo future (not overdue)
    // plus 1 cancelled past-due task (ignored).
    await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'T1 done',
      assigneePositionId: null,
      status: 'done',
      due: pastIso,
      milestoneId: ms1.milestone.id,
    });
    await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'T2 overdue',
      assigneePositionId: null,
      status: 'todo',
      due: pastIso,
      milestoneId: ms1.milestone.id,
    });
    await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'T3 future',
      assigneePositionId: null,
      status: 'in_progress',
      due: futureIso,
      milestoneId: ms1.milestone.id,
    });
    const cancelled = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'T4 cancelled',
      assigneePositionId: null,
      status: 'todo',
      due: pastIso,
      milestoneId: ms1.milestone.id,
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', {
      taskId: cancelled.id,
      status: 'cancelled',
    });

    const taskGoal = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Task Breakdown Goal',
      quarter: '2027-Q3',
      progressMode: 'auto_tasks',
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: taskGoal.goalId,
      projectId: proj.id,
      milestoneId: ms1.milestone.id,
    });

    const msGoal = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Milestone Breakdown Goal',
      quarter: '2027-Q3',
      progressMode: 'auto_milestones',
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: msGoal.goalId,
      projectId: proj.id,
    });

    const list = await query<ProjectGoalListResult>(owner.userId, org.orgId, 'projects.goal.list', {});
    const foundTaskGoal = list.goals.find((g) => g.id === taskGoal.goalId);
    expect(foundTaskGoal?.links).toHaveLength(1);
    expect(foundTaskGoal?.links[0]).toMatchObject({
      doneCount: 1,
      totalCount: 3,
      overdueCount: 1,
      progressPct: '33.33',
    });

    const foundMsGoal = list.goals.find((g) => g.id === msGoal.goalId);
    expect(foundMsGoal?.links).toHaveLength(1);
    expect(foundMsGoal?.links[0]).toMatchObject({
      doneCount: 1,
      totalCount: 2,
      overdueCount: 1,
      progressPct: '50',
    });
  });

  it('filters project board by goalId (project-level vs milestone-level) and includes aligned goals in weekly_status_source', async () => {
    const owner = await newPerson('owner-board');
    const org = await createOrg(db, {
      name: 'Board Goal Co',
      slug: `board-goal-co-${randomUUID().slice(0, 6)}`,
      ownerUserId: owner.userId,
    });

    const proj = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Core Platform',
    });
    const ms = await exec<ProjectMilestoneMutateResult>(owner.userId, org.orgId, 'projects.milestone.create', {
      projectId: proj.id,
      name: 'Release 1.0',
    });

    const tInMs = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'Milestone Task',
      assigneePositionId: null,
      milestoneId: ms.milestone.id,
    });
    const tOutsideMs = await exec<{ id: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj.id,
      title: 'General Project Task',
      assigneePositionId: null,
    });

    // Weekly status when Goals is OFF omits goals.
    const weeklyOff = await query<ProjectWeeklyStatusSource>(owner.userId, org.orgId, 'projects.weekly_status_source', {
      projectId: proj.id,
    });
    expect(weeklyOff.goals).toBeUndefined();

    // Board goalId filter when Goals is OFF returns 0 tasks cleanly.
    const boardOff = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: proj.id,
      goalId: randomUUID(),
    });
    expect(boardOff.tasks).toEqual([]);
    expect(boardOff.totalVisible).toBe(0);

    // Enable Goals and create two goals: one milestone-linked, one whole-project-linked.
    await exec<ProjectSettingsResult>(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const msGoal = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Ship Release 1.0',
      quarter: '2027-Q2',
    });
    const projGoal = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Platform Stability',
      quarter: '2027-Q2',
    });
    const unlinkedGoal = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Unrelated Goal',
      quarter: '2027-Q4',
    });

    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: msGoal.goalId,
      projectId: proj.id,
      milestoneId: ms.milestone.id,
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId: projGoal.goalId,
      projectId: proj.id,
    });

    const boardMsFiltered = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: proj.id,
      goalId: msGoal.goalId,
    });
    expect(boardMsFiltered.tasks.map((t) => t.id)).toEqual([tInMs.id]);

    const boardProjFiltered = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: proj.id,
      goalId: projGoal.goalId,
    });
    expect(boardProjFiltered.tasks.map((t) => t.id).sort()).toEqual([tInMs.id, tOutsideMs.id].sort());

    const boardUnlinked = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: proj.id,
      goalId: unlinkedGoal.goalId,
    });
    expect(boardUnlinked.tasks).toEqual([]);
    expect(boardUnlinked.totalVisible).toBe(0);

    // Weekly status includes both aligned goals (project-level and milestone-level), deduplicated.
    const weeklyOn = await query<ProjectWeeklyStatusSource>(owner.userId, org.orgId, 'projects.weekly_status_source', {
      projectId: proj.id,
    });
    expect(weeklyOn.goals).toBeDefined();
    expect(weeklyOn.goals?.map((g) => g.title).sort()).toEqual(['Platform Stability', 'Ship Release 1.0']);
    for (const g of weeklyOn.goals ?? []) {
      expect(g.quarter).toBe('2027-Q2');
      expect(g.status).toBe('active');
      expect(g.computedProgressPct).toBe('0');
    }
  });
});
