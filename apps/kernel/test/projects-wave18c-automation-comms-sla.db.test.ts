// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18C Slice 1 (#8594, Refs #8593): Real PostgreSQL 17 integration tests covering:
// 1) Tier 1 post_comms_message execution, safe placeholder interpolation, HTML/control-char stripping,
//    atomic default channel + "Cảnh báo tự động hóa" thread provisioning, counter increment, and idempotency.
// 2) post_comms_message on project-level (milestone.completed) and meeting-level (meeting.minutes_published) triggers
//    with zero meeting text interpolation.
// 3) Dry-run simulation preview (projects.automation.simulate) returning previewMessage with zero Comms writes.
// 4) Private project & cross-tenant RLS isolation on both Comms posts and projects.automation.sla_summary.
// 5) Live SLA watchdog summary counts, triageSlaHours sensitivity, activeSlaRulesCount, hasCommsEscalationRule,
//    and bounded top-5 breachedItems.
// 6) Cross-app eSign acceptance completion bridge (projects.automation.record_esign_completed) idempotency,
//    owner notification, Comms notice, PII sanitization, archived project no-op, and worker appOn guard.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationRecordEsignCompletedResult,
  type ProjectAutomationSimulateResult,
  type ProjectAutomationSlaSummaryResult,
  type ProjectCommsThreadGetResult,
  type ProjectCommsThreadListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  interpolateAutomationCommsMessage,
  projectsCommands,
  projectsQueries,
} from '@ludy/mod-projects';
import { runProjectsAutomationDispatchJob } from '../src/projects-automations-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SYSTEM = { type: 'system' as const, component: 'projects.automations' };
const suite = ADMIN ? describe : describe.skip;

describe('interpolateAutomationCommsMessage pure unit checks (#8594)', () => {
  it('interpolates only allowlisted placeholders and strips HTML and control characters', () => {
    const rendered = interpolateAutomationCommsMessage(
      'Cảnh báo {{task.key}} [{{task.priority}}/{{task.status}}] {{task.title}} quá {{overdue.days}} ngày tại {{project.name}} ({{rule.name}}) {{secret.token}}',
      {
        projectName: 'Dự án <b>SME</b>\u0007',
        ruleName: 'SLA quá hạn\u202E',
        taskKey: 'W18C-7',
        taskTitle: 'Xử lý <script>alert(1)</script> hóa đơn',
        taskPriority: 'urgent',
        taskStatus: 'in_progress',
        overdueDays: 3,
        isMeetingTrigger: false,
      },
    );
    expect(rendered).toContain('W18C-7');
    expect(rendered).toContain('[urgent/in_progress]');
    expect(rendered).toContain('Xử lý alert(1) hóa đơn');
    expect(rendered).toContain('quá 3 ngày');
    expect(rendered).toContain('Dự án SME');
    expect(rendered).toContain('SLA quá hạn');
    expect(rendered).not.toContain('<script>');
    expect(rendered).not.toContain('<b>');
    expect(rendered).not.toContain('\u0007');
    expect(rendered).not.toContain('\u202E');
    expect(rendered).toContain('{{secret.token}}');
  });

  it('never interpolates task or meeting fields on meeting triggers', () => {
    const rendered = interpolateAutomationCommsMessage(
      'Biên bản họp tại {{project.name}} ({{rule.name}}) {{task.title}} {{overdue.days}}',
      {
        projectName: 'Dự án Giao hàng',
        ruleName: 'Nhắc biên bản',
        taskKey: 'NO-1',
        taskTitle: 'SHOULD_NOT_APPEAR',
        taskPriority: 'urgent',
        taskStatus: 'todo',
        overdueDays: 5,
        isMeetingTrigger: true,
      },
    );
    expect(rendered).toBe('Biên bản họp tại Dự án Giao hàng (Nhắc biên bản)');
    expect(rendered).not.toContain('SHOULD_NOT_APPEAR');
    expect(rendered).not.toContain('NO-1');
  });

  it('redacts task fields when redactTaskFields is set (legal-entity-scoped task protection)', () => {
    const rendered = interpolateAutomationCommsMessage(
      '[{{rule.name}}] {{task.key}} {{task.title}} ({{task.priority}}) - {{project.name}}',
      {
        projectName: 'Dự án Pháp nhân',
        ruleName: 'Cảnh báo SLA',
        taskKey: 'LE-9',
        taskTitle: 'CONFIDENTIAL_ENTITY_TASK',
        taskPriority: 'urgent',
        taskStatus: 'in_progress',
        overdueDays: 4,
        isMeetingTrigger: false,
        redactTaskFields: true,
      },
    );
    expect(rendered).toBe('[Cảnh báo SLA] () - Dự án Pháp nhân');
    expect(rendered).not.toContain('CONFIDENTIAL_ENTITY_TASK');
    expect(rendered).not.toContain('LE-9');
  });

  it('preserves standalone < and > comparisons while stripping real HTML/XML tags and comments in O(n) (#8640)', () => {
    const baseCtx = {
      projectName: 'Dự án Toán',
      ruleName: 'Kiểm tra SLA',
      taskKey: 'MATH-1',
      taskTitle: 'Kiểm tra a < b && x > 5 (Step 1 -> Step 2) và a<5',
      taskPriority: 'high',
      taskStatus: 'todo',
      overdueDays: 1,
      isMeetingTrigger: false,
    };
    const renderedMath = interpolateAutomationCommsMessage(
      '{{task.title}} | <b>a < b</b> <!-- hidden --> <?xml version="1.0"?> | unclosed <tag',
      baseCtx,
    );
    expect(renderedMath).toBe(
      'Kiểm tra a < b && x > 5 (Step 1 -> Step 2) và a<5 | a < b | unclosed <tag',
    );
    expect(renderedMath).not.toContain('<b>');
    expect(renderedMath).not.toContain('</b>');
    expect(renderedMath).not.toContain('<!--');
    expect(renderedMath).not.toContain('<?xml');

    // Adversarial O(n) check: thousands of unclosed "<a" tokens finish instantaneously and preserve text.
    const adversarial = '<a '.repeat(2000);
    const renderedLong = interpolateAutomationCommsMessage('{{task.title}}', {
      ...baseCtx,
      taskTitle: adversarial,
    });
    expect(renderedLong.startsWith('<a <a ')).toBe(true);
    expect(renderedLong.length).toBeLessThanOrEqual(1000);
  });
});

suite('projects wave 18C slice 1: post_comms_message, SLA watchdog summary & eSign acceptance bridge (#8594)', () => {
  const dbName = `ludy_test_proj_w18c_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function newPerson(tag: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w18c.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { subject, email, userId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function inviteMember(ownerUserId: string, orgId: string, email: string, userId: string) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role: 'member' },
      { actor: asMfa(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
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
    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: wUrl.toString(), max: 2 });
    db = createDb(pool);

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
    };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('executes post_comms_message idempotently with safe interpolation, supports project/meeting triggers, and previews in simulate without writing', async () => {
    const owner = await newPerson('w18c-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 18C Alpha');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Triển khai ERP SME',
    });

    const overdueDate = new Date(Date.now() - 3 * DAY_MS).toISOString();
    const { taskId } = await exec<{ projectId: string; taskId: string }>(
      owner.userId,
      org.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Bàn giao <script>alert(1)</script> báo cáo nghiệm thu',
        assigneePositionId: null,
        due: overdueDate,
      },
    );
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId,
      priority: 'urgent',
    });

    // Dry-run simulate BEFORE any Comms channel/thread exists: returns interpolated previewMessage and writes zero rows.
    const simResult = await query<ProjectAutomationSimulateResult>(
      owner.userId,
      org.orgId,
      'projects.automation.simulate',
      {
        projectId,
        triggerEvent: 'task.overdue',
        conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
        actions: [
          {
            type: 'post_comms_message',
            messageTemplate: 'Quá hạn {{overdue.days}} ngày: {{task.title}} ({{task.priority}}) tại {{project.name}}',
          },
        ],
      },
    );
    expect(simResult.matchedCount).toBe(1);
    expect(simResult.plannedActions).toHaveLength(1);
    expect(simResult.plannedActions[0]?.type).toBe('post_comms_message');
    expect(simResult.plannedActions[0]?.tier).toBe(1);
    expect(simResult.plannedActions[0]?.previewMessage).toContain('Quá hạn 3 ngày:');
    expect(simResult.plannedActions[0]?.previewMessage).toContain('Triển khai ERP SME');
    expect(simResult.plannedActions[0]?.previewMessage).not.toContain('<script>');

    // Meeting simulate preview returns project name and never writes Comms rows.
    const meetingSim = await query<ProjectAutomationSimulateResult>(
      owner.userId,
      org.orgId,
      'projects.automation.simulate',
      {
        projectId,
        triggerEvent: 'meeting.minutes_published',
        conditions: [],
        actions: [
          {
            type: 'post_comms_message',
            messageTemplate: 'Biên bản họp mới cho {{project.name}} {{task.title}}',
          },
        ],
      },
    );
    expect(meetingSim.plannedActions[0]?.previewMessage).toBe('Biên bản họp mới cho Triển khai ERP SME');

    const commsBeforeDispatch = await withAdmin((c) =>
      c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_projects.project_comms_message WHERE org_id = $1', [
        org.orgId,
      ]),
    );
    expect(Number(commsBeforeDispatch.rows[0]?.n)).toBe(0);

    // Create Tier 1 overdue rule with post_comms_message.
    const createdRule = await exec<{ rule: { id: string } }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Cảnh báo SLA quá hạn',
        triggerEvent: 'task.overdue',
        conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
        actions: [
          {
            type: 'post_comms_message',
            messageTemplate:
              '[{{rule.name}}] {{task.title}} ({{task.priority}}/{{task.status}}) trễ {{overdue.days}} ngày - {{project.name}}',
          },
        ],
      },
    );
    expect(createdRule.rule.id).toBeTruthy();

    // First dispatch executes and lazily provisions default channel + system thread + message.
    const eventId1 = randomUUID();
    const d1 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: eventId1,
        triggerEvent: 'task.overdue',
        overdueDays: 3,
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(d1.applied).toBe(1);

    // Replaying the exact same triggerEventId is idempotent (no duplicate Comms post).
    const d1Replay = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: eventId1,
        triggerEvent: 'task.overdue',
        overdueDays: 3,
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(d1Replay.applied).toBe(0);

    // Second distinct triggerEventId reuses the same thread and increments message_count atomically.
    const eventId2 = randomUUID();
    const d2 = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        taskId,
        triggerEventId: eventId2,
        triggerEvent: 'task.overdue',
        overdueDays: 4,
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(d2.applied).toBe(1);

    // Also test project-level (milestone.completed) and meeting-level (meeting.minutes_published) post_comms_message.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Báo xong cột mốc',
      triggerEvent: 'milestone.completed',
      conditions: [],
      actions: [
        {
          type: 'post_comms_message',
          messageTemplate: '[{{rule.name}}] Hoàn thành cột mốc dự án {{project.name}}',
        },
      ],
    });
    const meetingRule = await exec<{ rule: { id: string } }>(
      owner.userId,
      org.orgId,
      'projects.automation.rule.create',
      {
        projectId,
        name: 'Báo biên bản họp',
        triggerEvent: 'meeting.minutes_published',
        conditions: [],
        actions: [
          {
            type: 'post_comms_message',
            messageTemplate: '[{{rule.name}}] Đã công bố biên bản cho {{project.name}} {{task.title}}',
          },
        ],
      },
    );

    const dMilestone = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        milestoneId: randomUUID(),
        triggerEventId: randomUUID(),
        triggerEvent: 'milestone.completed',
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(dMilestone.applied).toBe(1);

    const dMeeting = await workerRt.execute<ProjectAutomationDispatchResult>(
      'projects.automation.dispatch',
      {
        projectId,
        meetingId: randomUUID(),
        ruleIds: [meetingRule.rule.id],
        triggerEventId: randomUUID(),
        triggerEvent: 'meeting.minutes_published',
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(dMeeting.applied).toBe(1);

    const threads = await query<ProjectCommsThreadListResult>(owner.userId, org.orgId, 'projects.comms.thread.list', {
      projectId,
    });
    expect(threads.threads).toHaveLength(1);
    const alertThread = threads.threads[0]!;
    expect(alertThread.title).toBe(PROJECT_AUTOMATION_COMMS_THREAD_TITLE);
    expect(alertThread.channelSlug).toBe(PROJECT_COMMS_DEFAULT_CHANNEL_SLUG);
    expect(alertThread.createdBy).toBeNull();
    expect(alertThread.messageCount).toBe(4);

    const threadDetail = await query<ProjectCommsThreadGetResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.get',
      {
        projectId,
        threadId: alertThread.id,
      },
    );
    expect(threadDetail.messages).toHaveLength(4);
    expect(threadDetail.messages[0]?.authorUserId).toBeNull();
    expect(threadDetail.messages[0]?.linkedTaskId).toBe(taskId);
    expect(threadDetail.messages[0]?.body).toContain('[Cảnh báo SLA quá hạn]');
    expect(threadDetail.messages[0]?.body).toContain('trễ 3 ngày');
    expect(threadDetail.messages[0]?.body).not.toContain('<script>');
    expect(threadDetail.messages[2]?.linkedTaskId).toBeNull();
    expect(threadDetail.messages[2]?.body).toBe('[Báo xong cột mốc] Hoàn thành cột mốc dự án Triển khai ERP SME');
    expect(threadDetail.messages[3]?.body).toBe('[Báo biên bản họp] Đã công bố biên bản cho Triển khai ERP SME');
  });

  it('computes live SLA watchdog summary accurately and enforces private project & cross-tenant RLS', async () => {
    const owner = await newPerson('sla-owner');
    const outsider = await newPerson('sla-outsider');
    const orgBUser = await newPerson('sla-orgb');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 18C SLA Org');
    const orgB = await createOrg(rt, asUser(orgBUser.userId), 'Wave 18C Other Org');
    await inviteMember(owner.userId, org.orgId, outsider.email, outsider.userId);

    // Private project owned by owner (outsider is NOT a project member).
    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án SLA Riêng Tư',
      visibility: 'private',
    });

    const nowMs = Date.now();
    // 1) Overdue 3 days (urgent, unassigned)
    const tOverdue3d = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Hồ sơ nghiệm thu trễ 3 ngày',
      assigneePositionId: null,
      due: new Date(nowMs - 3 * DAY_MS - HOUR_MS).toISOString(),
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: tOverdue3d.taskId,
      priority: 'urgent',
    });

    // 2) Overdue 1 day (medium, unassigned)
    const tOverdue1d = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Kiểm thử API trễ 1 ngày',
      assigneePositionId: null,
      due: new Date(nowMs - 1 * DAY_MS - HOUR_MS).toISOString(),
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: tOverdue1d.taskId,
      priority: 'medium',
    });

    // 3) Overdue 4 days but DONE -> must NOT count
    const tDoneOverdue = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Việc đã xong',
      assigneePositionId: null,
      due: new Date(nowMs - 4 * DAY_MS).toISOString(),
    });
    await exec(owner.userId, org.orgId, 'kernel.task.set_status', {
      id: tDoneOverdue.taskId,
      status: 'done',
    });

    // 4) Non-overdue unassigned urgent task -> counts in unassignedUrgentTasksCount
    const tUrgentUnassigned = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Sự cố khẩn cấp chưa giao',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_metadata', {
      projectId,
      taskId: tUrgentUnassigned.taskId,
      priority: 'urgent',
    });

    // 5) Pending triage items: 4 old (6h ago) + 1 fresh (1h ago) -> tests triageSlaHours AND top-5 cap!
    const oldTriageIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const created = await exec<{ item: { id: string } }>(owner.userId, org.orgId, 'projects.triage.create', {
        projectId,
        sourceType: 'manual',
        priority: 'high',
        title: `Yêu cầu khách hàng cũ #${i + 1}`,
      });
      oldTriageIds.push(created.item.id);
    }
    await exec(owner.userId, org.orgId, 'projects.triage.create', {
      projectId,
      sourceType: 'manual',
      priority: 'low',
      title: 'Yêu cầu khách hàng mới',
    });

    // Backdate the 4 old triage items by 6 hours.
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.project_triage_item
            SET created_at = pg_catalog.now() - interval '6 hours'
          WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
        [org.orgId, oldTriageIds],
      ),
    );

    // Add 1 enabled SLA rule with post_comms_message and 1 disabled SLA rule.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'SLA tự động báo Comms',
      triggerEvent: 'task.overdue',
      conditions: [],
      actions: [{ type: 'post_comms_message', messageTemplate: 'Cảnh báo {{task.title}}' }],
      enabled: true,
    });
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Triage tạm tắt',
      triggerEvent: 'triage.received',
      conditions: [],
      actions: [{ type: 'notify_member', target: 'project_owner' }],
      enabled: false,
    });

    const summary4h = await query<ProjectAutomationSlaSummaryResult>(
      owner.userId,
      org.orgId,
      'projects.automation.sla_summary',
      { projectId, triageSlaHours: 4 },
    );
    expect(summary4h.projectId).toBe(projectId);
    expect(summary4h.overdueTasksCount).toBe(2);
    expect(summary4h.overdue2dCount).toBe(1);
    expect(summary4h.unassignedUrgentTasksCount).toBe(2);
    expect(summary4h.pendingTriageCount).toBe(5);
    expect(summary4h.pendingTriageBreachingSlaCount).toBe(4);
    expect(summary4h.triageSlaHours).toBe(4);
    expect(summary4h.activeSlaRulesCount).toBe(1);
    expect(summary4h.hasCommsEscalationRule).toBe(true);
    expect(summary4h.breachedItems).toHaveLength(5);
    expect(summary4h.breachedItems[0]?.id).toBe(tOverdue3d.taskId);
    expect(summary4h.breachedItems[0]?.kind).toBe('task');
    expect(summary4h.breachedItems[0]?.overdueDays).toBeGreaterThanOrEqual(3);

    // With triageSlaHours = 12, the 6-hour-old pending triage items are no longer breaching SLA.
    const summary12h = await query<ProjectAutomationSlaSummaryResult>(
      owner.userId,
      org.orgId,
      'projects.automation.sla_summary',
      { projectId, triageSlaHours: 12 },
    );
    expect(summary12h.pendingTriageCount).toBe(5);
    expect(summary12h.pendingTriageBreachingSlaCount).toBe(0);

    // Private project RLS: non-member outsider gets 404 on sla_summary AND on Comms thread list!
    await expect(
      query(outsider.userId, org.orgId, 'projects.automation.sla_summary', { projectId }),
    ).rejects.toMatchObject({ status: 404 });

    // Dispatch post_comms_message on private project and verify outsider still cannot see it.
    await workerRt.execute(
      'projects.automation.dispatch',
      {
        projectId,
        taskId: tOverdue3d.taskId,
        triggerEventId: randomUUID(),
        triggerEvent: 'task.overdue',
        overdueDays: 3,
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    const ownerThreads = await query<ProjectCommsThreadListResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.list',
      { projectId },
    );
    expect(ownerThreads.threads).toHaveLength(1);
    await expect(
      query(outsider.userId, org.orgId, 'projects.comms.thread.list', { projectId }),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-tenant isolation: Org B user cannot query Org A's project SLA summary.
    await expect(
      query(orgBUser.userId, orgB.orgId, 'projects.automation.sla_summary', { projectId }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('bridges eSign acceptance completion idempotently into Project Comms and owner notifications with zero PII leak', async () => {
    const owner = await newPerson('esign-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 18C eSign Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Bàn giao Khách hàng',
    });

    const envelopeId = randomUUID();
    const eventId = randomUUID();

    // Non-system human caller is refused with 403.
    await expect(
      exec(owner.userId, org.orgId, 'projects.automation.record_esign_completed', {
        projectId,
        envelopeId,
        eventId,
        certificateCode: 'SIGN-2027-ACCEPT-01',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Worker bridge invokes projects.automation.record_esign_completed cleanly.
    const workerRes = await runProjectsAutomationDispatchJob(
      { runtime: workerRt },
      {
        kind: 'esign_acceptance_completed',
        orgId: org.orgId,
        eventId,
        projectId,
        envelopeId,
        certificateCode: 'SIGN-2027-ACCEPT-01',
      },
    );
    expect(workerRes).toEqual({ applied: 1, deferredLocked: 0 });

    // Replaying the same eventId is completely idempotent (zero duplicate Comms message or notification).
    const replay = await workerRt.execute<ProjectAutomationRecordEsignCompletedResult>(
      'projects.automation.record_esign_completed',
      {
        projectId,
        envelopeId,
        eventId,
        certificateCode: 'SIGN-2027-ACCEPT-01',
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(replay.recorded).toBe(false);
    expect(replay.deduplicated).toBe(true);
    expect(replay.notified).toBe(0);

    // Malicious / PII certificateCode is stripped and never written to Comms.
    const piiEventId = randomUUID();
    const piiRes = await workerRt.execute<ProjectAutomationRecordEsignCompletedResult>(
      'projects.automation.record_esign_completed',
      {
        projectId,
        envelopeId: randomUUID(),
        eventId: piiEventId,
        certificateCode: 'signer@example.com 0901234567 <script>',
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(piiRes.recorded).toBe(true);

    const threads = await query<ProjectCommsThreadListResult>(owner.userId, org.orgId, 'projects.comms.thread.list', {
      projectId,
    });
    expect(threads.threads).toHaveLength(1);
    expect(threads.threads[0]?.messageCount).toBe(2);

    const detail = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: threads.threads[0]!.id,
    });
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]?.body).toBe(
      'Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign (Mã chứng thư: SIGN-2027-ACCEPT-01).',
    );
    expect(detail.messages[1]?.body).toBe('Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign.');
    expect(detail.messages[1]?.body).not.toContain('signer@example.com');
    expect(detail.messages[1]?.body).not.toContain('0901234567');
    expect(detail.messages[1]?.body).not.toContain('<script>');

    // Verify project owner received exactly 1 notification per distinct eventId.
    const notifRows = await withAdmin((c) =>
      c.query<{ kind: string; detail: { projectId?: string; envelopeId?: string; triggerEvent?: string } }>(
        `SELECT kind, detail
           FROM ludy_kernel.notification
          WHERE org_id = $1::uuid
            AND user_id = $2::uuid
            AND kind = 'projects.automation_alert'
            AND detail->>'triggerEvent' = 'esign.acceptance_completed'
          ORDER BY created_at ASC`,
        [org.orgId, owner.userId],
      ),
    );
    expect(notifRows.rows).toHaveLength(2);
    expect(notifRows.rows[0]?.detail.projectId).toBe(projectId);
    expect(notifRows.rows[0]?.detail.envelopeId).toBe(envelopeId);

    // Archived project is a clean no-op (does not throw or write).
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId });
    const archivedRes = await workerRt.execute<ProjectAutomationRecordEsignCompletedResult>(
      'projects.automation.record_esign_completed',
      {
        projectId,
        envelopeId: randomUUID(),
        eventId: randomUUID(),
        certificateCode: 'SIGN-ARCHIVED-01',
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(archivedRes).toEqual({
      recorded: false,
      deduplicated: false,
      notified: 0,
      channelId: null,
      threadId: null,
      messageId: null,
    });
  });
});
