// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15D Slice 2 (#7214, parent #7212):
//   1) Objective -> Key Results hierarchy, max depth 1 (service + DB trigger), max 10 active KRs cap
//   2) metric and auto_children rollups using decimal.js (clamping, zero target, archived exclusion)
//   3) Key task linking (taskId), mutual exclusion with milestoneId, auto_tasks deduplication,
//      #2604 private project isolation, and project.board goalId filter for task-level links
//   4) Weekly check-ins (projects.goal.checkin / projects.goal.checkins), RBAC, staleCheckin (> 7 days)
//   5) Member removal clears last_checkin_by via ON DELETE SET NULL; PDPL redacts last_checkin_note
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type ProjectBoard,
  type ProjectGoalCheckinsResult,
  type ProjectGoalLinkResult,
  type ProjectGoalListResult,
  type ProjectGoalMutateResult,
  type ProjectGoalUnlinkResult,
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

suite('Projects Wave 15D Slice 2: Objective -> KR Hierarchy, Key Task Links & Weekly Check-ins (#7214)', () => {
  const dbName = `ludy_test_proj_w15d_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15d-s2.test`;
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
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15d-s2-app-pw', ludy_worker: 'proj-w15d-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15d-s2-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces Objective -> KR hierarchy (max depth 1, max 10 active KRs) and computes metric & auto_children rollups via decimal.js', async () => {
    const owner = await newPerson('okr-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'OKR Hierarchy Co');
    await exec(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const { goalId: objId } = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Grow SME Adoption Q2',
      quarter: '2027-Q2',
      progressMode: 'auto_children',
    });

    // KR 1: metric mode 120 / 200 -> 60%
    const kr1 = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      parentGoalId: objId,
      title: 'Sign 200 active SMEs',
      quarter: '2027-Q2',
      progressMode: 'metric',
      metricType: 'number',
      targetValue: '200',
      currentValue: '120',
      unit: 'SMEs',
    });
    expect(kr1.goal.parentGoalId).toBe(objId);
    expect(kr1.goal.computedProgressPct).toBe('60');

    // KR 2: metric mode over-achieved 150 / 100 -> clamped 100%
    const kr2 = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      parentGoalId: objId,
      title: 'Reach 100M VND MRR',
      quarter: '2027-Q2',
      progressMode: 'metric',
      metricType: 'currency',
      targetValue: '100',
      currentValue: '150',
      unit: 'M VND',
    });
    expect(kr2.goal.computedProgressPct).toBe('100');

    // KR 3: metric mode zero target -> safe 0%
    const kr3 = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      parentGoalId: objId,
      title: 'Zero target guard KR',
      progressMode: 'metric',
      targetValue: '0',
      currentValue: '50',
    });
    expect(kr3.goal.computedProgressPct).toBe('0');

    // Parent Objective auto_children rollup: (60 + 100 + 0) / 3 = 53.33%
    const list1 = await query<ProjectGoalListResult>(owner.userId, org.orgId, 'projects.goal.list');
    const objView = list1.goals.find((g) => g.id === objId);
    expect(objView?.computedProgressPct).toBe('53.33');
    expect(objView?.childGoalCount).toBe(3);
    expect(objView?.visibleDoneCount).toBe(1);
    expect(objView?.visibleTotalCount).toBe(3);

    // Max depth 1 rejected via command
    await expect(
      exec(owner.userId, org.orgId, 'projects.goal.create', {
        parentGoalId: kr1.goalId,
        title: 'Grandchild not allowed',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_MAX_DEPTH_EXCEEDED' });

    // Max depth 1 also enforced by DB trigger directly
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_goal (org_id, parent_goal_id, title) VALUES ($1, $2, 'Direct grandchild')`,
          [org.orgId, kr1.goalId],
        ),
      ),
    ).rejects.toThrow(/PROJECT_GOAL_MAX_DEPTH_EXCEEDED/);

    // Cannot turn parent with children into a child of another objective
    const { goalId: obj2Id } = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Second Objective',
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.goal.update', {
        goalId: objId,
        parentGoalId: obj2Id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HAS_CHILDREN' });

    // Add 7 more KRs to hit the cap of 10 active children
    for (let i = 4; i <= 10; i++) {
      await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
        parentGoalId: objId,
        title: `KR #${i}`,
        progressMode: 'manual',
        manualProgressPct: '0',
      });
    }

    // 11th active KR is rejected
    await expect(
      exec(owner.userId, org.orgId, 'projects.goal.create', {
        parentGoalId: objId,
        title: 'KR #11 should fail',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_MAX_CHILDREN' });

    // Archiving KR 3 frees one active slot
    await exec(owner.userId, org.orgId, 'projects.goal.update', {
      goalId: kr3.goalId,
      status: 'archived',
    });
    const kr11 = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      parentGoalId: objId,
      title: 'KR #11 after archive',
    });
    expect(kr11.goal.parentGoalId).toBe(objId);
  });

  it('links key tasks (deduped in auto_tasks, mutually exclusive with milestoneId, RLS isolated on private projects, and filtered on board)', async () => {
    const owner = await newPerson('tl-owner');
    const outsider = await newPerson('tl-member');
    const org = await createOrg(rt, asUser(owner.userId), 'Task Link Co');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');
    await exec(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Org Delivery',
      visibility: 'org',
    });
    const { projectId: privProjId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret Delivery',
      visibility: 'private',
    });

    const t1 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Key Task Done',
      assigneePositionId: null,
    });
    const t2 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Key Task Open',
      assigneePositionId: null,
    });
    const t3 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Unlinked Task',
      assigneePositionId: null,
    });
    const privTask = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: privProjId,
      title: 'Private Task Done',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', { id: t1.taskId, status: 'done' });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', { id: privTask.taskId, status: 'done' });

    const { goalId } = await exec<ProjectGoalMutateResult>(owner.userId, org.orgId, 'projects.goal.create', {
      title: 'Ship Critical Tasks',
      progressMode: 'auto_tasks',
    });

    // Reject providing both milestoneId and taskId
    await expect(
      exec(owner.userId, org.orgId, 'projects.goal.link', {
        goalId,
        projectId: orgProjId,
        milestoneId: randomUUID(),
        taskId: t1.taskId,
      }),
    ).rejects.toThrow();

    // Link t1, t2, and privTask
    const link1 = await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId: orgProjId,
      taskId: t1.taskId,
    });
    expect(link1.taskId).toBe(t1.taskId);

    // Idempotent duplicate link returns same linkId
    const link1Dup = await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId: orgProjId,
      taskId: t1.taskId,
    });
    expect(link1Dup.linkId).toBe(link1.linkId);

    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId: orgProjId,
      taskId: t2.taskId,
    });
    await exec<ProjectGoalLinkResult>(owner.userId, org.orgId, 'projects.goal.link', {
      goalId,
      projectId: privProjId,
      taskId: privTask.taskId,
    });

    // Owner sees all 3 tasks (2 done / 3 total = 66.67%)
    const ownerList = await query<ProjectGoalListResult>(owner.userId, org.orgId, 'projects.goal.list');
    const ownerGoal = ownerList.goals.find((g) => g.id === goalId);
    expect(ownerGoal?.visibleDoneCount).toBe(2);
    expect(ownerGoal?.visibleTotalCount).toBe(3);
    expect(ownerGoal?.computedProgressPct).toBe('66.67');
    expect(ownerGoal?.links.some((l) => l.taskId === t1.taskId && l.taskTitle === 'Key Task Done')).toBe(true);

    // Outsider member cannot see private project link or count (1 done / 2 total = 50%)
    const memberList = await query<ProjectGoalListResult>(outsider.userId, org.orgId, 'projects.goal.list');
    const memberGoal = memberList.goals.find((g) => g.id === goalId);
    expect(memberGoal?.visibleDoneCount).toBe(1);
    expect(memberGoal?.visibleTotalCount).toBe(2);
    expect(memberGoal?.computedProgressPct).toBe('50');
    expect(memberGoal?.links.some((l) => l.projectId === privProjId)).toBe(false);

    // Board filtered by goalId returns only t1 and t2 (excludes unlinked t3)
    const board = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.project.board', {
      projectId: orgProjId,
      goalId,
    });
    expect(board.tasks.map((tk) => tk.id).sort()).toEqual([t1.taskId, t2.taskId].sort());
    expect(board.tasks.some((tk) => tk.id === t3.taskId)).toBe(false);

    // Unlink by tuple with taskId works
    const unlinked = await exec<ProjectGoalUnlinkResult>(owner.userId, org.orgId, 'projects.goal.unlink', {
      goalId,
      projectId: orgProjId,
      taskId: t2.taskId,
    });
    expect(unlinked.taskId).toBe(t2.taskId);
  });

  it('records weekly check-ins, serves history timeline, flags staleCheckin > 7 days, and handles member removal + PDPL redaction', async () => {
    const owner = await newPerson('ci-owner');
    const leaver = await newPerson('ci-leaver');
    const viewer = await newPerson('ci-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Checkin Co');
    await inviteAndAccept(owner.userId, org.orgId, leaver.email, leaver.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');
    await exec(owner.userId, org.orgId, 'projects.settings.goals_toggle', { enabled: true });

    const { goalId } = await exec<ProjectGoalMutateResult>(leaver.userId, org.orgId, 'projects.goal.create', {
      title: 'Weekly Checkin KPI',
      progressMode: 'metric',
      metricType: 'number',
      targetValue: '100',
      currentValue: '20',
      unit: 'leads',
    });

    // Viewer cannot submit check-in
    await expect(
      exec(viewer.userId, org.orgId, 'projects.goal.checkin', {
        goalId,
        health: 'at_risk',
        note: 'Viewer attempt',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Leaver (creator/owner of goal) submits check-in with PII in note
    const ci1 = await exec<ProjectGoalMutateResult>(leaver.userId, org.orgId, 'projects.goal.checkin', {
      goalId,
      health: 'at_risk',
      currentValue: '45',
      note: 'Waiting on approval from leaver@checkin-pdpl.test',
    });
    expect(ci1.goal.health).toBe('at_risk');
    expect(ci1.goal.currentValue).toBe('45');
    expect(ci1.goal.computedProgressPct).toBe('45');
    expect(ci1.goal.lastCheckinBy).toBe(leaver.userId);
    expect(ci1.goal.lastCheckinNote).toContain('leaver@checkin-pdpl.test');
    expect(ci1.goal.staleCheckin).toBe(false);

    // Viewer can read check-in history timeline
    const history = await query<ProjectGoalCheckinsResult>(viewer.userId, org.orgId, 'projects.goal.checkins', { goalId });
    expect(history.checkins).toHaveLength(1);
    expect(history.checkins[0]?.health).toBe('at_risk');
    expect(history.checkins[0]?.progressPct).toBe('45');
    expect(history.checkins[0]?.currentValue).toBe('45');
    expect(history.checkins[0]?.actorId).toBe(leaver.userId);
    expect(history.checkins[0]?.hasNote).toBe(true);

    // Backdate last_checkin_at by 9 days -> staleCheckin becomes true
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.project_goal SET last_checkin_at = pg_catalog.now() - interval '9 days' WHERE org_id = $1 AND id = $2`,
        [org.orgId, goalId],
      ),
    );
    const staleList = await query<ProjectGoalListResult>(owner.userId, org.orgId, 'projects.goal.list');
    expect(staleList.goals.find((g) => g.id === goalId)?.staleCheckin).toBe(true);

    // Member removal clears last_checkin_by cleanly via ON DELETE SET NULL
    await rt.execute(
      'kernel.member.remove',
      { userId: leaver.userId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const res = await c.query<{ last_checkin_by: string | null }>(
        `SELECT last_checkin_by FROM ludy_projects.project_goal WHERE org_id = $1 AND id = $2`,
        [org.orgId, goalId],
      );
      expect(res.rows[0]?.last_checkin_by).toBeNull();
    });

    // PDPL find + erase redacts last_checkin_note
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'leaver@checkin-pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toContain('ludy_projects.project_goal.last_checkin_note');

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'leaver@checkin-pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const res = await c.query<{ last_checkin_note: string | null }>(
        `SELECT last_checkin_note FROM ludy_projects.project_goal WHERE org_id = $1 AND id = $2`,
        [org.orgId, goalId],
      );
      expect(res.rows[0]?.last_checkin_note).not.toContain('leaver@checkin-pdpl.test');
    });
  });
});
