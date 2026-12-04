// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 12 Slice 2 (#6487, ADR-0065 section D2):
//   1) Scope creep across committed, added mid-sprint, removed, and carried-over tasks/points
//   2) Multi-sprint predictability (windowCycles default 12 / bounded)
//   3) Lead time medianHours & p75Hours from created_at -> done_at / audit_event
//   4) Distribution by priority, issueType, milestone + overdue / blocked / stalled PR counters
//   5) #2604 private project RLS 404, caller le_scope hiddenByEntityCount non-leakage, cross-org 404, agent rejection
//   6) projects.project.delivery_insights_source bounded samples, viewer AI gating, and ZERO ludy_notes reads
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectDeliveryAnalytics } from '@ludy/kernel-contract';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import {
  percentileHours,
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectDeliveryInsightsSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Delivery Pro Slice 2 (#6487, ADR-0065)', () => {
  const dbName = `ludy_test_proj_del_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-del-s2.test`;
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

  async function seedAgentAndRun(orgId: string, createdBy: string): Promise<AgentActor> {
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
    return { type: 'agent', agentId, runId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-del-s2-app-pw', ludy_worker: 'proj-del-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-del-s2-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, projectsManifest.tables], stepUp: 'required' }).register({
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
  }, 60_000);

  it('computes percentileHours accurately using linear interpolation', () => {
    expect(percentileHours([], 0.5)).toBeNull();
    expect(percentileHours([6], 0.5)).toBe(6);
    expect(percentileHours([2, 4, 6, 8], 0.5)).toBe(5);
    expect(percentileHours([2, 4, 6, 8], 0.75)).toBe(6.5);
  });

  it('computes scope creep, predictability, lead time, distributions, and risk counters with RLS and zero notes leakage', async () => {
    const owner = await newPerson('owner');
    const member = await newPerson('member');
    const restricted = await newPerson('restricted');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(db, { name: 'Delivery Pro Corp', slug: 'delivery-pro-corp', ownerUserId: owner.userId });
    const { orgId: otherOrgId } = await createOrg(db, { name: 'Other Corp', slug: 'other-del-corp', ownerUserId: outsider.userId });

    await inviteAndAccept(owner.userId, orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, restricted.email, restricted.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    const leMain = randomUUID();
    const leSecret = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, tax_code, kind)
         VALUES ($1, $2, 'Phap nhan Chinh', '0310000001', 'company'),
                ($1, $3, 'Phap nhan Mat', '0310000002', 'branch')`,
        [orgId, leMain, leSecret],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, le_scope, status)
         VALUES ($1, $2, 'Owner Seat', 'projects', 'owner', $3, ARRAY['*']::text[], 'active'),
                ($1, $4, 'Restricted Member Seat', 'projects', 'staff', $5, ARRAY[$6::text], 'active')`,
        [orgId, randomUUID(), owner.userId, randomUUID(), restricted.userId, leMain],
      );
      await c.query(
        `UPDATE ludy_kernel.membership
            SET scope_restricted = true,
                le_scope = ARRAY[$3::uuid]
          WHERE org_id = $1 AND user_id = $2`,
        [orgId, restricted.userId, leMain],
      );
    });

    const { projectId } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Core Shipping',
      cyclesEnabled: true,
      pointsEnabled: true,
    });

    const { milestone } = await exec<{ milestone: { id: string } }>(owner.userId, orgId, 'projects.milestone.create', {
      projectId,
      name: 'v1.0 Launch',
      targetOn: '2026-10-30',
    });

    const c1 = (await exec<{ cycle: { id: string } }>(owner.userId, orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 1',
      startsOn: '2026-09-01',
      endsOn: '2026-09-14',
    })).cycle.id;
    const c2 = (await exec<{ cycle: { id: string } }>(owner.userId, orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 2',
      startsOn: '2026-09-15',
      endsOn: '2026-09-28',
    })).cycle.id;
    const c3 = (await exec<{ cycle: { id: string } }>(owner.userId, orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint 3',
      startsOn: '2026-09-29',
      endsOn: '2026-10-12',
    })).cycle.id;

    // Sprint 1: 2 tasks (5 + 5 = 10 pts) committed before start; 1 completed (5 pts), 1 carried over to Sprint 2.
    const { taskId: t1 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Setup checkout schema',
    });
    const { taskId: tCarry } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Build webhook handler',
    });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: t1, storyPoints: 5 });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: tCarry, storyPoints: 5 });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: t1, cycleId: c1 });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tCarry, cycleId: c1 });
    await exec(owner.userId, orgId, 'projects.cycle.start', { projectId, cycleId: c1 });
    await exec(owner.userId, orgId, 'kernel.task.set_status', { taskId: t1, status: 'done' });
    await exec(owner.userId, orgId, 'projects.cycle.complete', {
      projectId,
      cycleId: c1,
      carryover: { mode: 'cycle', targetCycleId: c2 },
    });

    // Sprint 2: tCarry (5 pts) + t2 (3 pts) committed before start -> startCycle -> tMid (8 pts) added mid-sprint & removed t2; both tCarry & tMid done.
    const { taskId: t2 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Legacy migration cleanup',
    });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: t2, storyPoints: 3 });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: t2, cycleId: c2 });
    await exec(owner.userId, orgId, 'projects.cycle.start', { projectId, cycleId: c2 });

    // Remove t2 mid-sprint, add tMid (8 pts) mid-sprint
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: t2, cycleId: null });
    const { taskId: tMid } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Mid-sprint hotfix API',
    });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: tMid, storyPoints: 8 });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tMid, cycleId: c2 });
    await exec(owner.userId, orgId, 'kernel.task.set_status', { taskId: tCarry, status: 'done' });
    await exec(owner.userId, orgId, 'kernel.task.set_status', { taskId: tMid, status: 'done' });
    await exec(owner.userId, orgId, 'projects.cycle.complete', {
      projectId,
      cycleId: c2,
      carryover: { mode: 'backlog' },
    });

    // Sprint 3 (active): overdue blocker + blocked task + stalled PR + secret legal entity hidden task
    await exec(owner.userId, orgId, 'projects.cycle.start', { projectId, cycleId: c3 });
    const { taskId: tBlocker } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Rotate gateway certificate',
      due: '2025-01-15T10:00:00.000Z',
    });
    const { taskId: tBlocked } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Enable TLS endpoint',
    });
    await exec(owner.userId, orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: tBlocker,
      priority: 'urgent',
      issueType: 'bug',
      milestoneId: milestone.id,
    });
    await exec(owner.userId, orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: tBlocked,
      priority: 'high',
      issueType: 'feature',
      milestoneId: milestone.id,
    });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tBlocker, cycleId: c3 });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tBlocked, cycleId: c3 });
    await exec(owner.userId, orgId, 'projects.dependency.add', {
      projectId,
      blockerTaskId: tBlocker,
      blockedTaskId: tBlocked,
    });

    const { taskId: tSecret } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'SECRET_ENTITY_MERGER_TASK',
    });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tSecret, cycleId: c3 });

    // Seed exact timestamps for deterministic lead time (t1: 4h, tCarry: 8h, tMid: 12h), stalled PR (10 days old), and secret LE
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.task SET legal_entity_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, leSecret, tSecret]);
      await c.query(
        `UPDATE ludy_kernel.task
            SET created_at = '2026-09-01T00:00:00Z',
                done_at = '2026-09-01T04:00:00Z'
          WHERE org_id = $1 AND id = $2`,
        [orgId, t1],
      );
      await c.query(
        `UPDATE ludy_kernel.task
            SET created_at = '2026-09-10T00:00:00Z',
                done_at = '2026-09-10T08:00:00Z'
          WHERE org_id = $1 AND id = $2`,
        [orgId, tCarry],
      );
      await c.query(
        `UPDATE ludy_kernel.task
            SET created_at = '2026-09-20T00:00:00Z',
                done_at = '2026-09-20T12:00:00Z'
          WHERE org_id = $1 AND id = $2`,
        [orgId, tMid],
      );
      await c.query(
        `INSERT INTO ludy_projects.github_task_link
          (org_id, project_id, task_id, repo_full_name, kind, external_number, external_url, external_title, external_state, link_source, last_remote_event_at, updated_at)
         VALUES ($1, $2, $3, 'acme/core', 'pull_request', 77, 'https://github.com/acme/core/pull/77', 'Stalled PR title', 'open', 'manual', now() - interval '10 days', now() - interval '10 days')`,
        [orgId, projectId, tBlocked],
      );
    });

    // Insert a private/org note containing sentinel text to verify delivery_insights_source never reads ludy_notes
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.note (org_id, author_id, title, body, visibility)
         VALUES ($1, $2, 'SECRET_NOTE_SENTINEL', 'DO_NOT_LEAK_NOTE_BODY', 'org')`,
        [orgId, owner.userId],
      );
    });

    // 1. Inspect Sprint 1 scope creep (1 committed+done, 1 carriedOver) & multi-sprint predictability
    const s1Analytics = await query<ProjectDeliveryAnalytics>(owner.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
      cycleId: c1,
    });
    expect(s1Analytics.scopeCreep).toEqual({
      committedTasks: 2,
      committedPoints: 10,
      addedMidSprintTasks: 0,
      addedMidSprintPoints: 0,
      removedTasks: 0,
      removedPoints: 0,
      carriedOverTasks: 1,
      carriedOverPoints: 5,
    });

    // 2. Inspect Sprint 2 scope creep (tCarry 5 + t2 3 committed, tMid 8 added mid-sprint, t2 3 removed)
    const s2Analytics = await query<ProjectDeliveryAnalytics>(owner.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
      cycleId: c2,
    });
    expect(s2Analytics.scopeCreep.committedTasks).toBe(2);
    expect(s2Analytics.scopeCreep.committedPoints).toBe(8);
    expect(s2Analytics.scopeCreep.addedMidSprintTasks).toBe(1);
    expect(s2Analytics.scopeCreep.addedMidSprintPoints).toBe(8);
    expect(s2Analytics.scopeCreep.removedTasks).toBe(1);
    expect(s2Analytics.scopeCreep.removedPoints).toBe(3);
    expect(s2Analytics.scopeCreep.carriedOverTasks).toBe(0);

    // 3. Default (active Sprint 3) analytics for owner: leadTime sorted [4, 8, 12] -> median 8, p75 10
    const activeAnalytics = await query<ProjectDeliveryAnalytics>(owner.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
    });
    expect(activeAnalytics.selectedCycle?.id).toBe(c3);
    expect(activeAnalytics.predictability.cycles).toHaveLength(2);
    expect(activeAnalytics.predictability.cycles[0]!.ratioPct).toBe(50);
    expect(activeAnalytics.predictability.cycles[1]!.ratioPct).toBe(100);
    expect(activeAnalytics.predictability.averagePredictabilityPct).toBe(75);
    expect(activeAnalytics.leadTime).toEqual({ completedCount: 3, medianHours: 8, p75Hours: 10 });
    expect(activeAnalytics.distribution.overdueCount).toBe(1);
    expect(activeAnalytics.distribution.blockedCount).toBe(1);
    expect(activeAnalytics.distribution.stalledPrCount).toBe(1);
    expect(activeAnalytics.hiddenByEntityCount).toBe(0);

    const window1Analytics = await query<ProjectDeliveryAnalytics>(owner.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
      windowCycles: 1,
    });
    expect(window1Analytics.predictability.cycles).toHaveLength(1);
    expect(window1Analytics.predictability.cycles[0]!.cycleId).toBe(c2);

    // 4. Restricted le_scope caller sees hiddenByEntityCount === 1 and ZERO details of SECRET_ENTITY_MERGER_TASK
    const restrictedAnalytics = await query<ProjectDeliveryAnalytics>(
      restricted.userId,
      orgId,
      'projects.project.delivery_analytics',
      { projectId },
    );
    expect(restrictedAnalytics.hiddenByEntityCount).toBe(1);

    const restrictedInsightsSrc = await query<ProjectDeliveryInsightsSource>(
      restricted.userId,
      orgId,
      'projects.project.delivery_insights_source',
      { projectId },
    );
    expect(restrictedInsightsSrc.analytics.hiddenByEntityCount).toBe(1);
    expect(restrictedInsightsSrc.aiAllowed).toBe(true);
    const serialized = JSON.stringify(restrictedInsightsSrc);
    expect(serialized).not.toContain('SECRET_ENTITY_MERGER_TASK');
    expect(serialized).not.toContain('SECRET_NOTE_SENTINEL');
    expect(serialized).not.toContain('DO_NOT_LEAK_NOTE_BODY');

    // 5. Viewer can read deterministic analytics, while delivery_insights_source marks aiAllowed: false
    const viewerAnalytics = await query<ProjectDeliveryAnalytics>(viewer.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
    });
    expect(viewerAnalytics.leadTime.completedCount).toBe(3);
    const viewerSource = await query<ProjectDeliveryInsightsSource>(
      viewer.userId,
      orgId,
      'projects.project.delivery_insights_source',
      { projectId },
    );
    expect(viewerSource.aiAllowed).toBe(false);

    // 6. #2604 private project RLS & cross-org isolation & agent actor refusal
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Private Vault Project',
      visibility: 'private',
    });
    await expect(
      query(member.userId, orgId, 'projects.project.delivery_analytics', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query(outsider.userId, otherOrgId, 'projects.project.delivery_analytics', { projectId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query(outsider.userId, orgId, 'projects.project.delivery_analytics', { projectId }),
    ).rejects.toMatchObject({ status: 403 });

    const agentActor = await seedAgentAndRun(orgId, owner.userId);
    await expect(
      rt.query('projects.project.delivery_analytics', { projectId }, { actor: agentActor, orgId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('excludes pre-start unassigned churn and counts pre-start-removed then mid-sprint re-added tasks as addedMidSprint', async () => {
    const owner = await newPerson('churn-owner');
    const { orgId } = await createOrg(db, { name: 'Churn Scope Org', slug: 'churn-scope-org', ownerUserId: owner.userId });
    const { projectId } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Churn Project',
      cyclesEnabled: true,
      pointsEnabled: true,
    });
    const cycleId = (await exec<{ cycle: { id: string } }>(owner.userId, orgId, 'projects.cycle.create', {
      projectId,
      name: 'Sprint Churn',
      startsOn: '2026-10-01',
      endsOn: '2026-10-14',
    })).cycle.id;

    const { taskId: tCommitted } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Committed Task',
    });
    const { taskId: tPreRemoved } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Removed Before Start',
    });
    const { taskId: tReAdded } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId,
      title: 'Removed Before Start Then Re-added Mid-Sprint',
    });

    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: tCommitted, storyPoints: 5 });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: tPreRemoved, storyPoints: 3 });
    await exec(owner.userId, orgId, 'projects.task.set_points', { projectId, taskId: tReAdded, storyPoints: 8 });

    // Assign all 3 tasks while upcoming, then unassign both tPreRemoved and tReAdded BEFORE starting the cycle.
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tCommitted, cycleId });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tPreRemoved, cycleId });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tReAdded, cycleId });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tPreRemoved, cycleId: null });
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tReAdded, cycleId: null });

    await exec(owner.userId, orgId, 'projects.cycle.start', { projectId, cycleId });

    // Re-add tReAdded AFTER projects.cycle.start.
    await exec(owner.userId, orgId, 'projects.task.set_cycle', { projectId, taskId: tReAdded, cycleId });

    const analytics = await query<ProjectDeliveryAnalytics>(owner.userId, orgId, 'projects.project.delivery_analytics', {
      projectId,
      cycleId,
    });
    expect(analytics.scopeCreep).toEqual({
      committedTasks: 1,
      committedPoints: 5,
      addedMidSprintTasks: 1,
      addedMidSprintPoints: 8,
      removedTasks: 0,
      removedPoints: 0,
      carriedOverTasks: 0,
      carriedOverPoints: 0,
    });
  });
});
