// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15E Slice 2 (#7478, Refs #7475):
//   1) projects.automation.recommendations returns top missing 1-click recipes with real counts and excludes covered triggers
//   2) projects.automation.rule.list attaches batched lastRunAt, lastRunStatus, and recentFailedCount
//   3) projects.automation.runs.list supports status filter and batched ruleName, taskKey, and taskTitle
//   4) projects.automation.run.retry re-dispatches failed runs with deterministic UUIDs, caps at 3 retries,
//      strictly refuses meeting.* triggers, rejects applied/skipped/disabled runs, and denies viewer role
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectAutomationDispatchResult,
  ProjectAutomationRecommendationsResult,
  ProjectAutomationRuleView,
  ProjectAutomationRulesListResult,
  ProjectAutomationRunRetryResult,
  ProjectAutomationRunsListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15E Slice 2: Recommendations, Rule Health & Filterable Run Inspector (#7478)', () => {
  const dbName = `ludy_test_proj_w15e_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const asSystem = () => ({ type: 'system' as const, component: 'projects.automations' });

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15e-s2.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15e-s2-app-pw', ludy_worker: 'proj-w15e-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15e-s2-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w15e-s2-worker-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('returns tailored recommendations with real counts and excludes recipes already covered by enabled rules', async () => {
    const owner = await newPerson('w15e-s2-rec-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15E Recs Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Smart Recommendations Project',
    });

    // Empty project yields no recommendations.
    const emptyRecs = await query<ProjectAutomationRecommendationsResult>(
      owner.userId,
      org.orgId,
      'projects.automation.recommendations',
      { projectId },
    );
    expect(emptyRecs.recommendations).toEqual([]);

    // Create 2 overdue tasks, 1 urgent bug, 1 subtask parent, and 1 pending triage item.
    const { taskId: t1 } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Overdue checkout fix',
      assigneePositionId: null,
    });
    const { taskId: t2 } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Overdue invoice bug',
      assigneePositionId: null,
    });
    const pastDue = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await exec(owner.userId, org.orgId, 'projects.task.set_dates', { projectId, taskId: t1, due: pastDue });
    await exec(owner.userId, org.orgId, 'projects.task.set_dates', { projectId, taskId: t2, due: pastDue });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: t2,
      issueType: 'bug',
      priority: 'urgent',
    });
    await exec(owner.userId, org.orgId, 'projects.task.create_sub_issue', {
      projectId,
      parentTaskId: t1,
      title: 'Verify payment callback',
    });
    await exec(owner.userId, org.orgId, 'projects.triage.create', {
      projectId,
      sourceType: 'manual',
      title: 'Customer requested export button',
    });

    const recs = await query<ProjectAutomationRecommendationsResult>(
      owner.userId,
      org.orgId,
      'projects.automation.recommendations',
      { projectId },
    );
    expect(recs.recommendations).toHaveLength(3);
    expect(recs.recommendations[0]).toEqual({
      templateKey: 'overdue_escalate',
      triggerEvent: 'task.overdue',
      tier: 1,
      signalCount: 2,
    });
    expect(recs.recommendations.map((r) => r.templateKey)).toContain('urgent_bug_alert');

    // Enabling a task.overdue rule removes overdue_escalate from recommendations.
    await exec<{ rule: ProjectAutomationRuleView }>(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Escalate overdue',
      triggerEvent: 'task.overdue',
      conditions: [],
      actions: [{ type: 'notify_member', target: 'project_owner' }],
      enabled: true,
    });

    const afterEnable = await query<ProjectAutomationRecommendationsResult>(
      owner.userId,
      org.orgId,
      'projects.automation.recommendations',
      { projectId },
    );
    expect(afterEnable.recommendations.map((r) => r.templateKey)).not.toContain('overdue_escalate');
    expect(afterEnable.recommendations.map((r) => r.templateKey)).toContain('subtasks_done_complete');
  });

  it('attaches rule health, filters runs with batched enrichment, and enforces retry rules and RBAC', async () => {
    const owner = await newPerson('w15e-s2-run-owner');
    const viewer = await newPerson('w15e-s2-run-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15E Runs Org');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Run Inspector Project',
    });
    const { taskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Move to next sprint task',
      assigneePositionId: null,
    });

    // Rule 1: move_to_next_cycle fails when no cycle exists.
    const { rule: failingRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Auto move to next cycle',
        triggerEvent: 'task.created',
        conditions: [],
        actions: [{ type: 'move_to_next_cycle' }],
        enabled: true,
      },
    );

    // Rule 2: applied rule on task.priority_changed.
    const { rule: appliedRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Notify owner on priority change',
        triggerEvent: 'task.priority_changed',
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
        enabled: true,
      },
    );

    // Rule 3: meeting.minutes_published rule to verify retry strictly refuses meeting triggers.
    const { rule: meetingRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Meeting follow-up task',
        triggerEvent: 'meeting.minutes_published',
        conditions: [],
        actions: [{ type: 'create_task', title: 'Review meeting notes' }],
        enabled: true,
      },
    );

    // Dispatch failing rule, applied rule, and meeting rule via system actor.
    await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: randomUUID(),
        triggerEvent: 'task.created',
      },
      { actor: asSystem(), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: randomUUID(),
        triggerEvent: 'task.priority_changed',
      },
      { actor: asSystem(), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        meetingId: randomUUID(),
        ruleIds: [meetingRule.id],
        triggerEventId: randomUUID(),
        triggerEvent: 'meeting.minutes_published',
      },
      { actor: asSystem(), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Verify rule.list attaches batched health metrics.
    const rulesList = await query<ProjectAutomationRulesListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.list',
      { projectId },
    );
    const failingRuleView = rulesList.rules.find((r) => r.id === failingRule.id);
    const appliedRuleView = rulesList.rules.find((r) => r.id === appliedRule.id);
    expect(failingRuleView?.lastRunStatus).toBe('failed');
    expect(failingRuleView?.lastRunAt).toBeTruthy();
    expect(failingRuleView?.recentFailedCount).toBe(1);
    expect(appliedRuleView?.lastRunStatus).toBe('applied');
    expect(appliedRuleView?.recentFailedCount).toBe(0);

    // Verify runs.list status filter + batched ruleName & taskTitle enrichment.
    const failedRuns = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId, status: 'failed', limit: 20 },
    );
    expect(failedRuns.runs).toHaveLength(1);
    const failedRun = failedRuns.runs[0]!;
    expect(failedRun.ruleId).toBe(failingRule.id);
    expect(failedRun.ruleName).toBe('Auto move to next cycle');
    expect(failedRun.taskTitle).toBe('Move to next sprint task');

    const appliedRuns = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId, status: 'applied', limit: 20 },
    );
    const appliedNonMeetingRun = appliedRuns.runs.find((r) => r.ruleId === appliedRule.id)!;
    const meetingRun = appliedRuns.runs.find((r) => r.ruleId === meetingRule.id)!;
    expect(appliedNonMeetingRun).toBeDefined();
    expect(meetingRun).toBeDefined();

    // Viewer is denied run.retry with 403 FORBIDDEN.
    await expect(
      exec(viewer.userId, org.orgId, 'projects.automation.run.retry', {
        projectId,
        runId: failedRun.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Meeting trigger run is strictly refused.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.run.retry', {
        projectId,
        runId: meetingRun.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RETRY_MEETING_FORBIDDEN', status: 403 });

    // Applied run is rejected as non-retryable.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.run.retry', {
        projectId,
        runId: appliedNonMeetingRun.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RUN_NOT_RETRYABLE', status: 409 });

    // Disabled rule cannot be retried.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: failingRule.id,
      enabled: false,
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.run.retry', {
        projectId,
        runId: failedRun.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RULE_DISABLED', status: 409 });
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: failingRule.id,
      enabled: true,
    });

    // Retry 3 times with deterministic UUIDs; 4th attempt hits max 3 retries cap.
    const seenEventIds = new Set<string>();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const retryRes = await exec<ProjectAutomationRunRetryResult>(
        owner.userId,
        org.orgId,
        'projects.automation.run.retry',
        {
          projectId,
          runId: failedRun.id,
        },
      );
      expect(retryRes.attempt).toBe(attempt);
      expect(retryRes.retriedFromRunId).toBe(failedRun.id);
      expect(retryRes.triggerEventId).toMatch(UUID_RE);
      expect(seenEventIds.has(retryRes.triggerEventId)).toBe(false);
      seenEventIds.add(retryRes.triggerEventId);
      expect(retryRes.run?.status).toBe('failed');
      expect(retryRes.run?.detail.retryAttempt).toBe(attempt);
    }

    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.run.retry', {
        projectId,
        runId: failedRun.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_AUTOMATION_RETRY_LIMIT_EXCEEDED', status: 409 });

    // Fix the failing rule to notify_member, dispatch a fresh failed run first? No, test succeeding retry on a new failed run:
    const { rule: fixableRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Fixable rule',
        triggerEvent: 'task.status_changed',
        conditions: [],
        actions: [{ type: 'move_to_next_cycle' }],
        enabled: true,
      },
    );
    await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: randomUUID(),
        triggerEvent: 'task.status_changed',
      },
      { actor: asSystem(), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const fixableRuns = await query<ProjectAutomationRunsListResult>(
      owner.userId,
      org.orgId,
      'projects.automation.runs.list',
      { projectId, ruleId: fixableRule.id, status: 'failed', limit: 10 },
    );
    expect(fixableRuns.runs).toHaveLength(1);

    // Update rule action to succeed, then retry.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.update', {
      projectId,
      ruleId: fixableRule.id,
      actions: [{ type: 'set_priority', priority: 'high' }],
    });
    const successRetry = await exec<ProjectAutomationRunRetryResult>(
      owner.userId,
      org.orgId,
      'projects.automation.run.retry',
      {
        projectId,
        runId: fixableRuns.runs[0]!.id,
      },
    );
    expect(successRetry.attempt).toBe(1);
    expect(successRetry.dispatch.applied).toBe(1);
    expect(successRetry.run?.status).toBe('applied');
  });
});
