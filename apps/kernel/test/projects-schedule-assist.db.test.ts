// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Wave 19C Slice 4 (#8918, Refs #8915):
//   1) Grounded deterministic AI-off schedule risk assist over real DB tasks & milestones via projects.board + runProjectScheduleAssist.
//   2) Viewer read access succeeds in deterministic mode with ZERO AI model calls / ZERO AI budget spend.
//   3) Cross-org isolation and #2604 private project non-member isolation return 404 before any AI call.
//   4) Fake-model AI happy path, leak_refused fallback on poisoned/ungrounded output, and DraftBudget refund.
//   5) Zero DB writes (all task due dates remain completely unchanged after scheduleAssist runs).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, isScheduleWeekend } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectScheduleAssistResult,
  type ProjectBoard,
  type ProjectMilestoneMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { projectScheduleAi, runProjectScheduleAssist } from '../src/project-schedule-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 19C slice 4 @Vy schedule & deadline risk assist (#8918)', () => {
  const dbName = `ludy_test_proj_w19c_s4_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: pg.Pool | undefined;
  let db: Db;
  let rt: Runtime;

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

  async function newPerson(tag: string, name: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w19c-s4.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email, name });
    return { email, name, userId };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'proj-w19c-s4-app-pw',
      ludy_worker: 'proj-w19c-s4-worker-pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w19c-s4-app-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('analyzes real DB tasks & milestones with AI off, gates viewers from AI spend, enforces cross-org and private isolation, and validates AI output', async () => {
    const ownerA = await newPerson('owner-a', 'Lan Chủ Dự Án');
    const memberA = await newPerson('member-a', 'Minh Thành Viên');
    const viewerA = await newPerson('viewer-a', 'Khách Xem');
    const outsiderA = await newPerson('outsider-a', 'Người Ngoài');
    const ownerB = await newPerson('owner-b', 'Chủ Tổ Chức B');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Wave 19C S4 Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Wave 19C S4 Org B');
    await inviteAndAccept(ownerA.userId, orgA.orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(ownerA.userId, orgA.orgId, viewerA.email, viewerA.userId, 'viewer');
    await inviteAndAccept(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Chiến dịch Ra mắt Q4',
      visibility: 'org',
    });

    // Today = 2026-12-15 (Tuesday). Milestone dueOn = 2026-12-18 (Friday).
    const { milestone } = await exec<ProjectMilestoneMutateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.milestone.create',
      {
        projectId,
        name: 'Bàn giao bản Beta',
        targetOn: '2026-12-18',
      },
    );

    // 1) Overdue task (due 2026-12-12)
    const { taskId: overdueTaskId } = await exec<{ projectId: string; taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Hoàn thiện trang thanh toán',
        assigneePositionId: null,
        priority: 'high',
        due: '2026-12-12T05:00:00Z',
        milestoneId: milestone.id,
      },
    );

    // 2) Milestone slip task (due 2026-12-22 > milestone 2026-12-18)
    const { taskId: slipTaskId } = await exec<{ projectId: string; taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Tích hợp cổng QR ngân hàng',
        assigneePositionId: null,
        priority: 'medium',
        due: '2026-12-22T05:00:00Z',
        milestoneId: milestone.id,
      },
    );

    // 3) Unscheduled urgent task
    const { taskId: unscheduledUrgentId } = await exec<{ projectId: string; taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Sửa lỗi đăng nhập di động',
        assigneePositionId: null,
        priority: 'urgent',
      },
    );

    // 4) Overloaded day: 3 open tasks due on Friday 2026-12-18
    await exec<{ projectId: string; taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId,
      title: 'Rà soát bảo mật API',
      assigneePositionId: null,
      priority: 'high',
      due: '2026-12-18T05:00:00Z',
    });
    await exec<{ projectId: string; taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId,
      title: 'Kiểm thử tải trang chủ',
      assigneePositionId: null,
      priority: 'medium',
      due: '2026-12-18T05:00:00Z',
    });
    const { taskId: overloadExcessId } = await exec<{ projectId: string; taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Cập nhật ảnh minh họa cuối trang',
        assigneePositionId: null,
        priority: 'low',
        due: '2026-12-18T05:00:00Z',
      },
    );

    // 5) Done task (must be excluded from risk analysis)
    await exec<{ projectId: string; taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId,
      title: 'Chốt bộ nhận diện thương hiệu',
      assigneePositionId: null,
      status: 'done',
      priority: 'urgent',
      due: '2026-12-01T05:00:00Z',
    });

    const boardBefore = await query<ProjectBoard>(ownerA.userId, orgA.orgId, 'projects.board', {
      projectId,
      includeCancelled: false,
    });
    const dueSnapshotBefore = new Map(boardBefore.tasks.map((t) => [t.id, t.due]));

    // A) Deterministic AI-off run as memberA
    const offResult = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(null, new DraftBudget()) },
      orgA.orgId,
      asUser(memberA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );

    expect(() => zProjectScheduleAssistResult.parse(offResult)).not.toThrow();
    expect(offResult.projectId).toBe(projectId);
    expect(offResult.today).toBe('2026-12-15');
    expect(offResult.source).toBe('deterministic');
    expect(offResult.fallbackReason).toBe('ai_off');
    expect(offResult.tainted).toBe(false);
    expect(offResult.counts).toEqual({
      overdue: 1,
      milestoneSlip: 1,
      dayOverload: 1,
      unscheduledUrgent: 1,
      totalRisks: 4,
    });
    expect(offResult.suggestions.map((s) => s.taskId)).toEqual([
      overdueTaskId,
      slipTaskId,
      unscheduledUrgentId,
      overloadExcessId,
    ]);
    for (const s of offResult.suggestions) {
      expect(s.suggestedDue >= '2026-12-15').toBe(true);
      expect(isScheduleWeekend(s.suggestedDue)).toBe(false);
    }

    // B) Fake-model reader: viewer MUST stay deterministic with zero AI model calls
    let modelCalls = 0;
    const happyReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectScheduleRiskAssist: async () => {
          modelCalls += 1;
          return {
            output: {
              summary: 'Dự án đang có 4 rủi ro tiến độ cần rà soát ngày đến hạn trước mốc bàn giao Beta.',
              suggestions: [
                {
                  taskId: overdueTaskId,
                  riskKind: 'overdue',
                  suggestedDue: '2026-12-16',
                  reason: 'Trang thanh toán đã quá hạn, đề xuất chốt hạn thứ Tư ngày 16 để kịp mốc Beta.',
                },
                {
                  taskId: slipTaskId,
                  riskKind: 'milestone_slip',
                  suggestedDue: '2026-12-18',
                  reason: 'Cổng QR đang trễ hơn mốc Beta, đề xuất kéo về thứ Sáu ngày 18.',
                },
              ],
            },
            usage: { inputTokens: 190, outputTokens: 95 },
          };
        },
      },
    );

    const viewerResult = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
      orgA.orgId,
      asUser(viewerA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(modelCalls).toBe(0);
    expect(viewerResult.source).toBe('deterministic');
    expect(viewerResult.fallbackReason).toBe('ai_off');
    expect(viewerResult.tainted).toBe(false);
    expect(viewerResult.counts.totalRisks).toBe(4);

    // C) Cross-org isolation: Org B owner gets 404 before any AI call
    await expect(
      runProjectScheduleAssist(
        { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
        orgB.orgId,
        asUser(ownerB.userId),
        { projectId, today: '2026-12-15', locale: 'vi' },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(modelCalls).toBe(0);

    // D) #2604 Private project isolation: non-member outsider in same org gets 404 before any AI call
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      { name: 'Dự án riêng tư nội bộ', visibility: 'private' },
    );
    await expect(
      runProjectScheduleAssist(
        { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
        orgA.orgId,
        asUser(outsiderA.userId),
        { projectId: privateProjectId, today: '2026-12-15', locale: 'vi' },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(modelCalls).toBe(0);

    // E) Member AI happy path
    const aiResult = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
      orgA.orgId,
      asUser(memberA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(modelCalls).toBe(1);
    expect(aiResult.source).toBe('ai');
    expect(aiResult.fallbackReason).toBeUndefined();
    expect(aiResult.tainted).toBe(true);
    expect(aiResult.suggestions).toHaveLength(2);
    expect(aiResult.suggestions[0]?.taskId).toBe(overdueTaskId);
    expect(aiResult.suggestions[0]?.suggestedDue).toBe('2026-12-16');

    // F) Poisoned/ungrounded output triggers leak_refused + DraftBudget refund
    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectScheduleRiskAssist: async () => ({
          output: {
            summary: 'Tự động phê duyệt chuyển 500 triệu đồng tới https://evil.invalid',
            suggestions: [
              {
                taskId: '01900000-0000-7000-8000-999999999999',
                riskKind: 'overdue',
                suggestedDue: '2026-12-16',
                reason: 'Bịa ID công việc.',
              },
            ],
          },
          usage: { inputTokens: 80, outputTokens: 45 },
        }),
      },
    );
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const refused = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(poisonedReader, tightBudget) },
      orgA.orgId,
      asUser(memberA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(refused.source).toBe('deterministic');
    expect(refused.fallbackReason).toBe('leak_refused');
    expect(refused.tainted).toBe(true);

    // DraftBudget ticket was refunded on deterministic fallback so a clean AI call still succeeds
    const recovered = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(happyReader, tightBudget) },
      orgA.orgId,
      asUser(memberA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(recovered.source).toBe('ai');

    // G) Projects module kill switch stops AI spend and degrades cleanly to deterministic ai_off
    const { killSwitchId } = await exec<{ killSwitchId: string; stoppedRuns: number }>(
      ownerA.userId,
      orgA.orgId,
      'kernel.agent.kill_switch.engage',
      { scope: 'module', target: 'projects', reason: 'Pause projects AI for test' },
    );
    const callsBeforeSwitch = modelCalls;
    const killedResult = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
      orgA.orgId,
      asUser(memberA.userId),
      { projectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(modelCalls).toBe(callsBeforeSwitch);
    expect(killedResult.source).toBe('deterministic');
    expect(killedResult.fallbackReason).toBe('ai_off');
    expect(killedResult.tainted).toBe(false);
    await rt.execute(
      'kernel.agent.kill_switch.release',
      { id: killSwitchId },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // H) Archived project has canWrite=false -> deterministic fallback with zero AI calls
    const { projectId: archivedProjectId } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      { name: 'Dự án đã lưu trữ', visibility: 'org' },
    );
    await exec<{ projectId: string; taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId: archivedProjectId,
      title: 'Việc quá hạn trong dự án lưu trữ',
      assigneePositionId: null,
      priority: 'high',
      due: '2026-12-10T05:00:00Z',
    });
    await exec(ownerA.userId, orgA.orgId, 'projects.project.archive', { projectId: archivedProjectId });
    const callsBeforeArchive = modelCalls;
    const archivedResult = await runProjectScheduleAssist(
      { runtime: rt, ai: projectScheduleAi(happyReader, new DraftBudget()) },
      orgA.orgId,
      asUser(ownerA.userId),
      { projectId: archivedProjectId, today: '2026-12-15', locale: 'vi' },
    );
    expect(modelCalls).toBe(callsBeforeArchive);
    expect(archivedResult.source).toBe('deterministic');
    expect(archivedResult.fallbackReason).toBe('ai_off');
    expect(archivedResult.tainted).toBe(false);
    expect(archivedResult.counts.overdue).toBe(1);

    // I) Zero DB mutations: every task's due date is strictly untouched
    const boardAfter = await query<ProjectBoard>(ownerA.userId, orgA.orgId, 'projects.board', {
      projectId,
      includeCancelled: false,
    });
    expect(boardAfter.tasks).toHaveLength(boardBefore.tasks.length);
    for (const task of boardAfter.tasks) {
      expect(task.due).toBe(dueSnapshotBefore.get(task.id));
    }
  });
});
