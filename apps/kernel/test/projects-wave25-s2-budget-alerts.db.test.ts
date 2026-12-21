// SPDX-License-Identifier: AGPL-3.0-only
// Wave 25 Slice 2 (#9541, Refs #9538): PG17 DB + worker integration tests for:
//   - Edge-triggered projects.budget.threshold_crossed outbox emission (80%, 100%, negative margin, reset on budget raise, zero duplicate spam)
//   - Non-manager member time logging triggering threshold crossings without exposing internal cost/margin
//   - Tier-1 budget.threshold_crossed automation dispatch (notify_member, post_comms_message, emit_webhook, create_task; 0 AI tokens; wake_mcp_agent skipped)
//   - Home projects.today manager-only costStatus (80%/100%) and marginStatus === 'negative' alerts (hidden from member/viewer)
//   - Upgraded @Vy Budget & Margin Risk Brief (manager decimal.js labor/expense/margin/runway vs non-manager redaction, AI-on + AI-off).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, withAiScope, type AiConfig, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_TIME_ZONE,
  zProjectAutomationRule,
  zProjectBudgetHealthBriefResult,
  zTodayItems,
  type ProjectAutomationRuleView,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectBudgetHealthInputsSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectBudgetHealthBrief, projectBudgetHealthAi } from '../src/project-budget-health-ai.ts';
import { runProjectsAutomationDispatchJob } from '../src/projects-automations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TEST_AI_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

function vnTodayDate(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Wave 25 Slice 2: Over-Budget & Margin Alerts, budget.threshold_crossed Automation & @Vy Margin Brief (#9541)', () => {
  const dbName = `ludy_test_proj_w25s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-w25s2.test`;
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

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function readBudgetThresholdEvents(orgId: string, projectId: string) {
    return withAdmin(async (c) => {
      const { rows } = await c.query<{
        event_id: string;
        payload: {
          projectId: string;
          previousTier: string;
          costAlertTier: string;
          marginNegativeCrossed: boolean;
          crossedThresholds: string[];
        };
      }>(
        `SELECT id AS event_id, payload
           FROM ludy_kernel.outbox_event
          WHERE org_id = $1::uuid
            AND type = 'projects.budget.threshold_crossed'
            AND payload->>'projectId' = $2
          ORDER BY created_at ASC, id ASC`,
        [orgId, projectId],
      );
      return rows;
    });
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    db = createDb(pool);
    const shipped = ['kernel', 'projects'] as const;
    const kernelCmds = buildKernelCommands({ shippedModules: shipped });
    const kernelQ = kernelQueries({
      inboundDomain: null,
      apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
    });

    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...kernelCmds, ...projectsCommands],
      queries: [...kernelQ, ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCmds, ...projectsCommands],
      queries: [...kernelQ, ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('fires projects.budget.threshold_crossed once per upward edge crossing, resets on budget raise, dispatches Tier-1 automations, surfaces manager-only Today alerts, and grounds @Vy brief', async () => {
    const owner = await person('owner-w25s2');
    const member = await person('member-w25s2');
    const viewer = await person('viewer-w25s2');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 25 Alerts Co');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án Cảnh báo Ngân sách W25',
      billingMode: 'fixed_fee',
      budgetAmount: '10000000.00',
      budgetCurrency: 'VND',
      budgetHours: '50.00',
      defaultHourlyCostRate: '1000000.0000',
    });

    // Reject task conditions and task-only actions on budget.threshold_crossed rules.
    await expect(
      exec(org.orgId, owner.userId, 'projects.automation.rule.create', {
        projectId,
        name: 'Invalid condition on budget trigger',
        triggerEvent: 'budget.threshold_crossed',
        conditions: [{ field: 'priority', op: 'eq', value: 'high' }],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.automation.rule.create', {
        projectId,
        name: 'Invalid task action on budget trigger',
        triggerEvent: 'budget.threshold_crossed',
        conditions: [],
        actions: [{ type: 'set_status', status: 'done' }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.automation.rule.create', {
        projectId,
        name: 'Invalid task-only notify target on budget trigger',
        triggerEvent: 'budget.threshold_crossed',
        conditions: [],
        actions: [{ type: 'notify_member', target: 'assignee' }],
      }),
    ).rejects.toMatchObject({ status: 422 });

    // Create Tier-1 budget.threshold_crossed automation rule covering notify_member, post_comms_message, emit_webhook, create_task.
    const { rule } = await exec<{ rule: ProjectAutomationRuleView }>(
      org.orgId,
      owner.userId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Cảnh báo vượt 80% ngân sách / biên lợi nhuận âm',
        triggerEvent: 'budget.threshold_crossed',
        conditions: [],
        actions: [
          { type: 'notify_member', target: 'project_owner' },
          {
            type: 'post_comms_message',
            messageTemplate: 'Cảnh báo ngân sách tại {{project.name}}: quy tắc {{rule.name}} vừa kích hoạt.',
          },
          { type: 'emit_webhook', url: 'https://hooks.example.com/ludy-budget-alert' },
          { type: 'create_task', title: 'Rà soát chi phí vượt ngưỡng & biên lợi nhuận', priority: 'high' },
        ],
      },
    );
    expect(zProjectAutomationRule.parse(rule).triggerEvent).toBe('budget.threshold_crossed');

    // Create a second wake_mcp_agent-only rule to verify wake_mcp_agent is skipped cleanly.
    const { rule: wakeOnlyRule } = await exec<{ rule: ProjectAutomationRuleView }>(
      org.orgId,
      owner.userId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Wake-only rule skipped',
        triggerEvent: 'budget.threshold_crossed',
        conditions: [],
        actions: [{ type: 'wake_mcp_agent' }],
      },
    );

    const recentStart = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const todayVn = vnTodayDate();

    // 1) Below 80%: 5h logged by regular member -> 5,000,000 VND (50% burn). Zero threshold events.
    await exec(org.orgId, member.userId, 'projects.time.log', {
      projectId,
      startedAt: recentStart,
      durationMinutes: 300,
      billable: false,
    });
    expect(await readBudgetThresholdEvents(org.orgId, projectId)).toHaveLength(0);

    // 2) Non-manager member logs another 3.5h -> 8,500,000 VND (85% burn -> none -> warning_80). Emits ONCE.
    await exec(org.orgId, member.userId, 'projects.time.log', {
      projectId,
      startedAt: recentStart,
      durationMinutes: 210,
      billable: false,
    });
    const eventsAt85 = await readBudgetThresholdEvents(org.orgId, projectId);
    expect(eventsAt85).toHaveLength(1);
    expect(eventsAt85[0]?.payload).toMatchObject({
      projectId,
      previousTier: 'none',
      costAlertTier: 'warning_80',
      marginNegativeCrossed: false,
      crossedThresholds: ['warning_80'],
    });

    // Verify projects.today shows costBudgetWarning (85%) for owner and hides it from non-manager member and viewer.
    const todayAt85Owner = zTodayItems.parse(await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', {}));
    expect(todayAt85Owner).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `cost-warn:${projectId}`,
          severity: 'warn',
          title: { key: 'projects.costBudgetWarning', params: { pct: 85 } },
          amount: '8500000.0000',
          currency: 'VND',
        }),
      ]),
    );
    const todayAt85Member = zTodayItems.parse(await query<TodayItem[]>(org.orgId, member.userId, 'projects.today', {}));
    expect(todayAt85Member.some((i) => i.id.includes(projectId))).toBe(false);
    const todayAt85Viewer = zTodayItems.parse(await query<TodayItem[]>(org.orgId, viewer.userId, 'projects.today', {}));
    expect(todayAt85Viewer).toEqual([]);

    // 3) Unrelated project edit (rename) & small expense staying in warning_80 (90%) -> ZERO duplicate events.
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      name: 'Dự án Cảnh báo Ngân sách W25 (Đổi tên)',
    });
    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'software',
      title: 'Gói công cụ bổ sung',
      incurredOn: todayVn,
      amount: '500000',
      currency: 'VND',
      billable: false,
    });
    expect(await readBudgetThresholdEvents(org.orgId, projectId)).toHaveLength(1);

    // 4) Expense pushes total cost to exactly 10,000,000 VND (100% burn -> warning_80 -> over_100, margin = 0 not negative). Emits ONCE.
    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'contractor',
      title: 'Chi phí thuê ngoài đợt 1',
      incurredOn: todayVn,
      amount: '1000000',
      currency: 'VND',
      billable: false,
    });
    const eventsAt100 = await readBudgetThresholdEvents(org.orgId, projectId);
    expect(eventsAt100).toHaveLength(2);
    expect(eventsAt100[1]?.payload).toMatchObject({
      projectId,
      previousTier: 'warning_80',
      costAlertTier: 'over_100',
      marginNegativeCrossed: false,
      crossedThresholds: ['over_100'],
    });
    const todayAt100Owner = zTodayItems.parse(await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', {}));
    expect(todayAt100Owner).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `cost-over:${projectId}`,
          severity: 'block',
          title: { key: 'projects.costBudgetExceeded', params: { pct: 100 } },
        }),
      ]),
    );

    // 5) Expense pushes total cost to 12,000,000 VND (120% burn, margin -20% negative -> margin_negative_alerted false -> true). Emits ONCE.
    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'ads',
      title: 'Chi phí quảng cáo phát sinh',
      incurredOn: todayVn,
      amount: '2000000',
      currency: 'VND',
      billable: false,
    });
    const eventsAt120 = await readBudgetThresholdEvents(org.orgId, projectId);
    expect(eventsAt120).toHaveLength(3);
    expect(eventsAt120[2]?.payload).toMatchObject({
      projectId,
      previousTier: 'over_100',
      costAlertTier: 'over_100',
      marginNegativeCrossed: true,
      crossedThresholds: ['margin_negative'],
    });

    // Another expense staying over 100% and negative margin -> ZERO duplicate event!
    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'other',
      title: 'Chi phí phát sinh thêm',
      incurredOn: todayVn,
      amount: '500000',
      currency: 'VND',
      billable: false,
    });
    expect(await readBudgetThresholdEvents(org.orgId, projectId)).toHaveLength(3);

    // Verify projects.today surfaces marginNegative (severity block) for owner and hides it from member.
    const todayNegOwner = zTodayItems.parse(await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', {}));
    expect(todayNegOwner).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `margin-negative:${projectId}`,
          severity: 'block',
          title: { key: 'projects.marginNegative', params: { pct: 125 } },
          amount: '12500000.0000',
          currency: 'VND',
        }),
      ]),
    );
    const todayNegMember = zTodayItems.parse(await query<TodayItem[]>(org.orgId, member.userId, 'projects.today', {}));
    expect(todayNegMember.some((i) => i.id.includes(projectId))).toBe(false);

    // 6) Dispatch the threshold event via worker (0 AI tokens) and verify all 4 actions + idempotency + wake skip + zero cost leakage.
    const firstEventId = eventsAt85[0]!.event_id;
    const dispatchRes = await runProjectsAutomationDispatchJob(
      { runtime: workerRt },
      {
        orgId: org.orgId,
        eventId: firstEventId,
        triggerEvent: 'budget.threshold_crossed',
        projectId,
        triggeredAt: new Date().toISOString(),
      },
    );
    expect(dispatchRes).toEqual({ applied: 1, deferredLocked: 0 });

    // Replaying the same eventId is completely idempotent (0 new runs).
    const replayRes = await runProjectsAutomationDispatchJob(
      { runtime: workerRt },
      {
        orgId: org.orgId,
        eventId: firstEventId,
        triggerEvent: 'budget.threshold_crossed',
        projectId,
        triggeredAt: new Date().toISOString(),
      },
    );
    expect(replayRes).toEqual({ applied: 0, deferredLocked: 0 });

    // Inspect DB side effects: notification, Comms message, queued webhook event, created task, and skipped wake-only run.
    await withAdmin(async (c) => {
      const notifs = await c.query<{ kind: string; user_id: string; detail: Record<string, unknown> }>(
        `SELECT kind, user_id, detail
           FROM ludy_kernel.notification
          WHERE org_id = $1::uuid
            AND kind = 'projects.automation_alert'`,
        [org.orgId],
      );
      expect(notifs.rows).toHaveLength(1);
      expect(notifs.rows[0]?.user_id).toBe(owner.userId);
      expect(notifs.rows[0]?.detail).toEqual({
        projectId,
        ruleId: rule.id,
        triggerEvent: 'budget.threshold_crossed',
      });

      const comms = await c.query<{ body: string }>(
        `SELECT m.body
           FROM ludy_projects.project_comms_message m
          WHERE m.org_id = $1::uuid
            AND m.project_id = $2::uuid`,
        [org.orgId, projectId],
      );
      expect(comms.rows).toHaveLength(1);
      expect(comms.rows[0]?.body).toContain('Cảnh báo ngân sách tại');
      expect(comms.rows[0]?.body).not.toContain('8500000');
      expect(comms.rows[0]?.body).not.toContain('12500000');

      const webhookOutbox = await c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload
           FROM ludy_kernel.outbox_event
          WHERE org_id = $1::uuid
            AND type = 'projects.automation.webhook_requested'`,
        [org.orgId],
      );
      expect(webhookOutbox.rows).toHaveLength(1);
      expect(webhookOutbox.rows[0]?.payload).toMatchObject({
        projectId,
        ruleId: rule.id,
        triggerEvent: 'budget.threshold_crossed',
        url: 'https://hooks.example.com/ludy-budget-alert',
      });

      const tasks = await c.query<{ title: string }>(
        `SELECT t.title
           FROM ludy_projects.project_task pt
           JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
          WHERE pt.org_id = $1::uuid
            AND pt.project_id = $2::uuid`,
        [org.orgId, projectId],
      );
      expect(tasks.rows.map((r) => r.title)).toContain('Rà soát chi phí vượt ngưỡng & biên lợi nhuận');

      const wakeRun = await c.query<{ status: string; detail: Record<string, unknown> }>(
        `SELECT status, detail
           FROM ludy_projects.project_automation_run
          WHERE org_id = $1::uuid
            AND rule_id = $2::uuid
            AND trigger_event_id = $3::uuid`,
        [org.orgId, wakeOnlyRule.id, firstEventId],
      );
      expect(wakeRun.rows[0]?.status).toBe('skipped');
      expect(wakeRun.rows[0]?.detail).toMatchObject({ reason: 'wake_mcp_agent_unsupported' });
    });

    // Security regression: non-managers cannot observe or retry budget.threshold_crossed run rows, rule run-telemetry, or proposals.
    const ownerRuns = await query<{ runs: Array<{ id: string; ruleId: string; triggerEvent: string; status: string }> }>(
      org.orgId,
      owner.userId,
      'projects.automation.runs.list',
      { projectId },
    );
    const ownerBudgetRun = ownerRuns.runs.find((r) => r.ruleId === rule.id && r.triggerEvent === 'budget.threshold_crossed');
    expect(ownerBudgetRun).toBeDefined();
    const memberRuns = await query<{ runs: Array<{ ruleId: string; triggerEvent: string }> }>(
      org.orgId,
      member.userId,
      'projects.automation.runs.list',
      { projectId },
    );
    expect(memberRuns.runs.some((r) => r.triggerEvent === 'budget.threshold_crossed')).toBe(false);
    const viewerRuns = await query<{ runs: Array<{ ruleId: string; triggerEvent: string }> }>(
      org.orgId,
      viewer.userId,
      'projects.automation.runs.list',
      { projectId },
    );
    expect(viewerRuns.runs.some((r) => r.triggerEvent === 'budget.threshold_crossed')).toBe(false);

    await expect(
      exec(org.orgId, member.userId, 'projects.automation.run.retry', {
        projectId,
        runId: ownerBudgetRun!.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    const ownerRulesList = await query<{
      rules: Array<{ id: string; lastRunAt: string | null; lastRunStatus: string | null; recentFailedCount: number }>;
    }>(org.orgId, owner.userId, 'projects.automation.rule.list', { projectId });
    const ownerBudgetRule = ownerRulesList.rules.find((r) => r.id === rule.id);
    expect(ownerBudgetRule?.lastRunAt).not.toBeNull();
    expect(ownerBudgetRule?.lastRunStatus).toBe('applied');

    const memberRulesList = await query<{
      rules: Array<{ id: string; lastRunAt: string | null; lastRunStatus: string | null; recentFailedCount: number }>;
    }>(org.orgId, member.userId, 'projects.automation.rule.list', { projectId });
    const memberBudgetRule = memberRulesList.rules.find((r) => r.id === rule.id);
    expect(memberBudgetRule?.lastRunAt).toBeNull();
    expect(memberBudgetRule?.lastRunStatus).toBeNull();
    expect(memberBudgetRule?.recentFailedCount).toBe(0);

    const viewerRulesList = await query<{
      rules: Array<{ id: string; lastRunAt: string | null; lastRunStatus: string | null; recentFailedCount: number }>;
    }>(org.orgId, viewer.userId, 'projects.automation.rule.list', { projectId });
    const viewerBudgetRule = viewerRulesList.rules.find((r) => r.id === rule.id);
    expect(viewerBudgetRule?.lastRunAt).toBeNull();
    expect(viewerBudgetRule?.lastRunStatus).toBeNull();
    expect(viewerBudgetRule?.recentFailedCount).toBe(0);

    const memberProposals = await query<{ proposals: Array<{ ruleId: string | null }> }>(
      org.orgId,
      member.userId,
      'projects.automation.proposal.list',
      { projectId },
    );
    expect(memberProposals.proposals).toEqual([]);

    // 7) Upgraded @Vy Budget & Margin Risk Brief (manager gets cost/margin/runway; non-manager gets none; AI-off + AI-on grounded).
    const ownerSource = await query<ProjectBudgetHealthInputsSource>(
      org.orgId,
      owner.userId,
      'projects.budget.health_inputs',
      { projectId, timeZone: DEFAULT_TIME_ZONE },
    );
    expect(ownerSource.metrics.laborCostAmount).toBe('8500000.0000');
    expect(ownerSource.metrics.expenseTotalAmount).toBe('4000000.0000');
    expect(ownerSource.metrics.totalActualCostAmount).toBe('12500000.0000');
    expect(ownerSource.metrics.grossMarginAmount).toBe('-2500000.0000');
    expect(ownerSource.metrics.grossMarginPct).toBe('-25.0');
    expect(ownerSource.metrics.marginStatus).toBe('negative');

    const memberSource = await query<ProjectBudgetHealthInputsSource>(
      org.orgId,
      member.userId,
      'projects.budget.health_inputs',
      { projectId, timeZone: DEFAULT_TIME_ZONE },
    );
    expect(memberSource.metrics.totalActualCostAmount).toBeUndefined();
    expect(memberSource.metrics.grossMarginAmount).toBeUndefined();

    const offBrief = zProjectBudgetHealthBriefResult.parse(
      await prepareProjectBudgetHealthBrief(
        projectBudgetHealthAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 })),
        org.orgId,
        owner.userId,
        ownerSource,
        'vi',
      ),
    );
    expect(offBrief.aiState).toBe('off');
    expect(offBrief.riskStatus).toBe('over_budget');
    expect(offBrief.narrative).toContain('12.500.000');
    expect(offBrief.narrative).toContain('-2.500.000');
    expect(offBrief.narrative).toContain('-25%');

    const fakeMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const reader = new InboxReader(TEST_AI_CONFIG, {
      projectBudgetHealthBrief: async () => ({
        output: {
          sentences: [
            'Chi phí thực tế đạt 12.500.000 VND gồm 8.500.000 VND nhân công và 4.000.000 VND chi phí ngoài giờ công.',
            'Biên lợi nhuận gộp đang âm -2.500.000 VND (-25%) và dự kiến còn 0 tuần.',
            'Cần rà soát chi phí và chốt phụ lục phát sinh trước khi thực hiện thêm.',
          ],
          draftSuggestion: 'Đề xuất chốt phụ lục bổ sung dự toán 10.000.000 VND trước khi triển khai tiếp.',
        },
        usage: { inputTokens: 110, outputTokens: 70 },
      }),
    });
    const aiBrief = zProjectBudgetHealthBriefResult.parse(
      await withAiScope({ orgId: org.orgId, meter: fakeMeter }, () =>
        prepareProjectBudgetHealthBrief(
          projectBudgetHealthAi(
            { projectBudgetHealthBrief: reader.projectBudgetHealthBrief.bind(reader) },
            new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
          ),
          org.orgId,
          owner.userId,
          ownerSource,
          'vi',
        ),
      ),
    );
    expect(aiBrief.usedAi).toBe(true);
    expect(aiBrief.aiState).toBe('used');
    expect(aiBrief.tainted).toBe(true);
    expect(aiBrief.riskStatus).toBe('over_budget');

    // 8) Raising budget resets alert state cleanly without firing; re-crossing 80% fires once!
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      budgetAmount: '25000000.00', // 12.5M / 25M = 50% -> resets to none & false
    });
    expect(await readBudgetThresholdEvents(org.orgId, projectId)).toHaveLength(3);

    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'contractor',
      title: 'Chi phí đợt mới sau tăng ngân sách',
      incurredOn: todayVn,
      amount: '8000000', // 20.5M / 25M = 82% -> crosses warning_80 again!
      currency: 'VND',
      billable: false,
    });
    const eventsAfterReset = await readBudgetThresholdEvents(org.orgId, projectId);
    expect(eventsAfterReset).toHaveLength(4);
    expect(eventsAfterReset[3]?.payload).toMatchObject({
      projectId,
      previousTier: 'none',
      costAlertTier: 'warning_80',
      marginNegativeCrossed: false,
      crossedThresholds: ['warning_80'],
    });
  });
});
