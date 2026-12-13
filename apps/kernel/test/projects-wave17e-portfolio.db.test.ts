// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17E Slice 1+2 (Refs #8341): Project schedule dates/health persistence, validation,
// projects.portfolio.overview derived spans, decimal.js budget burn, assignee workload,
// and strict org_id + #2604 private-project RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectDetail,
  zProjectListResult,
  zProjectPortfolioOverviewResult,
  type ProjectDetail,
  type ProjectListResult,
  type ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 17E Slice 1+2: Cross-Project Portfolio Dashboard & Roadmap Gantt (Refs #8341)', () => {
  const dbName = `ludy_test_proj_portfolio_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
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

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-portfolio.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const execMfa = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function createAssignedSeat(orgId: string, ownerId: string, holderUserId: string, title: string): Promise<string> {
    const { positionId } = await execMfa<{ positionId: string }>(orgId, ownerId, 'kernel.position.create', {
      title,
      module: 'kernel',
      roleKey: 'kernel.delivery',
    });
    await execMfa(orgId, ownerId, 'kernel.position.assign', {
      id: positionId,
      holder: { type: 'user', userId: holderUserId },
    });
    return positionId;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('persists startOn, targetOn, healthStatus and rejects inverted date ranges', async () => {
    const owner = await person('owner-dates');
    const org = await createOrg(rt, asUser(owner.userId), 'Portfolio Dates Co');

    // Reject targetOn < startOn on create.
    await expect(
      exec(org.orgId, owner.userId, 'projects.project.create', {
        name: 'Inverted Dates',
        startOn: '2026-06-15',
        targetOn: '2026-06-10',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_INVALID_DATE_RANGE' });

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Launch Campaign',
      startOn: '2026-05-01',
      targetOn: '2026-07-31',
      healthStatus: 'on_track',
    });

    const detail = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId }),
    );
    expect(detail.startOn).toBe('2026-05-01');
    expect(detail.targetOn).toBe('2026-07-31');
    expect(detail.healthStatus).toBe('on_track');

    const listed = zProjectListResult.parse(
      await query<ProjectListResult>(org.orgId, owner.userId, 'projects.project.list', {}),
    );
    expect(listed.projects.find((p) => p.id === projectId)).toMatchObject({
      startOn: '2026-05-01',
      targetOn: '2026-07-31',
      healthStatus: 'on_track',
    });

    // Reject partial update that makes targetOn < existing startOn.
    await expect(
      exec(org.orgId, owner.userId, 'projects.project.update', {
        projectId,
        targetOn: '2026-04-30',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_INVALID_DATE_RANGE' });

    // Update health and clear dates cleanly.
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      healthStatus: 'at_risk',
      startOn: null,
      targetOn: null,
    });
    const updated = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId }),
    );
    expect(updated.healthStatus).toBe('at_risk');
    expect(updated.startOn).toBeNull();
    expect(updated.targetOn).toBeNull();
  });

  it('aggregates derived date spans, milestones, task counts, decimal.js budget burn, and workload in projects.portfolio.overview', async () => {
    const owner = await person('owner-agg');
    const member = await person('member-agg');
    const org = await createOrg(rt, asUser(owner.userId), 'Portfolio Agg Co');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    const memberSeatId = await createAssignedSeat(org.orgId, owner.userId, member.userId, 'Delivery Lead');

    // Project 1: explicit dates + budget + billable time + tasks (done, in_progress, overdue) + milestones.
    const { projectId: p1 } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Client Portal',
      startOn: '2026-01-10',
      targetOn: '2026-04-30',
      healthStatus: 'at_risk',
      billingMode: 'fixed_fee',
      budgetAmount: '1000000.00',
      budgetCurrency: 'VND',
      budgetHours: '10.00',
    });

    // 20m + 40m at 800000.00/h = 266666.67 + 533333.33 = 800000.00 exactly (80.0% warning_80).
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId: p1,
      startedAt: '2026-02-01T02:00:00.000Z',
      durationMinutes: 20,
      billable: true,
      hourlyRate: '800000.00',
    });
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId: p1,
      startedAt: '2026-02-01T03:00:00.000Z',
      durationMinutes: 40,
      billable: true,
      hourlyRate: '800000.00',
    });

    await exec(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId: p1,
      name: 'Beta Release',
      targetOn: '2026-03-15',
    });
    const msAlpha = await exec<{ milestone: { id: string } }>(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId: p1,
      name: 'Alpha Sign-off',
      targetOn: '2026-02-15',
    });
    await exec(org.orgId, owner.userId, 'projects.milestone.update', {
      projectId: p1,
      milestoneId: msAlpha.milestone.id,
      status: 'completed',
    });

    // Overdue open task assigned to memberSeatId.
    await exec(org.orgId, owner.userId, 'projects.task.create', {
      projectId: p1,
      title: 'Overdue Architecture Review',
      assigneePositionId: memberSeatId,
      startOn: '2024-01-01',
      due: '2024-01-15T10:00:00.000Z',
      status: 'in_progress',
    });
    // Completed task (must NOT count as overdue or active workload).
    await exec(org.orgId, owner.userId, 'projects.task.create', {
      projectId: p1,
      title: 'Kickoff Workshop',
      assigneePositionId: memberSeatId,
      due: '2024-01-05T10:00:00.000Z',
      status: 'done',
    });

    // Project 2: NO explicit dates, relies on derived task + milestone dates.
    const { projectId: p2 } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Zero Setup SME Project',
      healthStatus: 'on_track',
    });
    await exec(org.orgId, owner.userId, 'projects.task.create', {
      projectId: p2,
      title: 'Draft Proposal',
      assigneePositionId: memberSeatId,
      startOn: '2027-03-01',
      due: '2027-03-20T10:00:00.000Z',
      status: 'todo',
    });
    await exec(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId: p2,
      name: 'Go Live',
      targetOn: '2027-04-10',
    });

    // Project 3: Archived (excluded by default, included when includeArchived=true).
    const { projectId: pArchived } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Archived 2025 Migration',
      healthStatus: 'off_track',
    });
    await exec(org.orgId, owner.userId, 'projects.project.archive', { projectId: pArchived });

    const overview = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org.orgId, owner.userId, 'projects.portfolio.overview', {}),
    );

    expect(overview.projects.map((p) => p.id)).toEqual([p1, p2]);
    expect(overview.totals).toMatchObject({
      projectCount: 2,
      onTrackCount: 1,
      atRiskCount: 1,
      offTrackCount: 0,
      unsetHealthCount: 0,
      totalTasks: 3,
      completedTasks: 1,
      overdueTasks: 1,
    });

    const item1 = overview.projects.find((p) => p.id === p1)!;
    expect(item1.startOn).toBe('2026-01-10');
    expect(item1.targetOn).toBe('2026-04-30');
    expect(item1.totalTasks).toBe(2);
    expect(item1.completedTasks).toBe(1);
    expect(item1.inProgressTasks).toBe(1);
    expect(item1.overdueTasks).toBe(1);
    expect(item1.completionPct).toBe(50);
    expect(item1.milestones.map((m) => m.name)).toEqual(['Alpha Sign-off', 'Beta Release']);
    expect(item1.milestones[0]?.completedAt).not.toBeNull();
    expect(item1.milestones[1]?.completedAt).toBeNull();
    expect(item1.budgetSummary).toMatchObject({
      hasBudget: true,
      spentAmount: '800000.00',
      burnPct: '80.0',
      status: 'warning_80',
    });

    const item2 = overview.projects.find((p) => p.id === p2)!;
    expect(item2.startOn).toBeNull();
    expect(item2.targetOn).toBeNull();
    expect(item2.derivedStartOn).toBe('2027-03-01');
    expect(item2.derivedTargetOn).toBe('2027-04-10');
    expect(item2.budgetSummary).toBeNull();

    // Workload aggregates across both visible active projects for member.
    expect(overview.workload).toEqual([
      expect.objectContaining({
        userId: member.userId,
        activeTaskCount: 2,
        overdueTaskCount: 1,
        projectCount: 2,
      }),
    ]);

    // Filter by healthStatus and includeArchived.
    const archivedView = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org.orgId, owner.userId, 'projects.portfolio.overview', {
        includeArchived: true,
        healthStatus: 'off_track',
      }),
    );
    expect(archivedView.projects.map((p) => p.id)).toEqual([pArchived]);
  });

  it('enforces #2604 private-project RLS and cross-org isolation on projects.portfolio.overview', async () => {
    const owner = await person('owner-rls');
    const invited = await person('invited-rls');
    const outsider = await person('outsider-rls');
    const otherOrgOwner = await person('other-org-owner');

    const org1 = await createOrg(rt, asUser(owner.userId), 'RLS Agency');
    const org2 = await createOrg(rt, asUser(otherOrgOwner.userId), 'Other Org');
    await inviteAndJoin(org1.orgId, owner.userId, invited, 'member');
    await inviteAndJoin(org1.orgId, owner.userId, outsider, 'member');

    const invitedSeatId = await createAssignedSeat(org1.orgId, owner.userId, invited.userId, 'Secret Ops Lead');

    // Org-visible project.
    const { projectId: publicProjId } = await exec<{ projectId: string }>(org1.orgId, owner.userId, 'projects.project.create', {
      name: 'Public Website',
      visibility: 'org',
      healthStatus: 'on_track',
    });

    // Private project owned by owner, with ONLY `invited` as member (NOT `outsider`).
    const { projectId: privateProjId } = await exec<{ projectId: string }>(org1.orgId, owner.userId, 'projects.project.create', {
      name: 'Confidential M&A',
      visibility: 'private',
      healthStatus: 'off_track',
      memberUserIds: [owner.userId, invited.userId],
    });
    await exec(org1.orgId, owner.userId, 'projects.task.create', {
      projectId: privateProjId,
      title: 'Private Due Diligence',
      assigneePositionId: invitedSeatId,
      due: '2024-02-01T10:00:00.000Z',
      status: 'in_progress',
    });
    await exec(org1.orgId, owner.userId, 'projects.milestone.create', {
      projectId: privateProjId,
      name: 'Confidential Signing',
      targetOn: '2026-09-01',
    });

    // Invited member sees BOTH public and private projects + private workload.
    const invitedView = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org1.orgId, invited.userId, 'projects.portfolio.overview', {}),
    );
    expect(invitedView.projects.map((p) => p.id).sort()).toEqual([publicProjId, privateProjId].sort());
    expect(invitedView.totals.overdueTasks).toBe(1);
    expect(invitedView.workload).toHaveLength(1);

    // Outsider member NEVER sees the private project, its milestones, totals, or its workload count!
    const outsiderView = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org1.orgId, outsider.userId, 'projects.portfolio.overview', {}),
    );
    expect(outsiderView.projects.map((p) => p.id)).toEqual([publicProjId]);
    expect(outsiderView.totals).toMatchObject({
      projectCount: 1,
      onTrackCount: 1,
      offTrackCount: 0,
      totalTasks: 0,
      overdueTasks: 0,
    });
    expect(outsiderView.workload).toEqual([]);

    // Org 2 NEVER sees anything from Org 1.
    const org2View = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org2.orgId, otherOrgOwner.userId, 'projects.portfolio.overview', {}),
    );
    expect(org2View.projects).toEqual([]);
    expect(org2View.workload).toEqual([]);
  });

  it('rejects healthStatus, startOn, and targetOn updates from viewers and non-owner members with FORBIDDEN', async () => {
    const owner = await person('owner-auth');
    const nonOwnerMember = await person('member-auth');
    const viewer = await person('viewer-auth');
    const org = await createOrg(rt, asUser(owner.userId), 'Auth Guard Co');
    await inviteAndJoin(org.orgId, owner.userId, nonOwnerMember, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Owner Managed Project',
      startOn: '2026-06-01',
      targetOn: '2026-08-01',
      healthStatus: 'on_track',
    });

    await expect(
      exec(org.orgId, viewer.userId, 'projects.project.update', {
        projectId,
        healthStatus: 'off_track',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      exec(org.orgId, nonOwnerMember.userId, 'projects.project.update', {
        projectId,
        healthStatus: 'at_risk',
        startOn: '2026-06-15',
        targetOn: '2026-09-01',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
