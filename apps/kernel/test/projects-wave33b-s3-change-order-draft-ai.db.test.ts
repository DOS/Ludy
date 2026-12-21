// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 33B Slice 3 (#10549):
// Metered @Vy Scope Creep Detector & Change-Order Drafter.
// Covers:
//   - Manager-only RBAC on projects.change_order.draft_source (owner/admin/project-owner allowed;
//     non-manager member & viewer 403 before reading budget/rate/cost signals; cross-org & private-project
//     non-member 404; template & archived projects 409).
//   - All 4 deterministic scope creep signals: HOURS_OVERRUN, UNESTIMATED_SCOPE_TASKS, MILESTONE_SLIP,
//     and PORTAL_CHANGE_REQUESTS.
//   - Zero client PII in portal feedback (no author_name, submitter_email_hash, email, or phone) and
//     omitted decision PII on existing change orders (no decided_by_name, decided_by_email_hash, decision_note).
//   - Strict financial grounding: groundedHourlyRate === null -> suggestedAmountDelta === null; explicit
//     billable hourly_rate -> decimal.js grounded suggestedAmountDelta.
//   - Metered AI execution under 'projects.change_order_draft' via withAiScope, short-circuits
//     (forbidden, empty, off, paused via kill switch, budget, busy), fail-closed refused fallback,
//     and strict read-only non-mutation (zero DB writes to project_change_order or audit_event).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectChangeOrderVyDraftResult,
  type ProjectChangeOrderMutateResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectChangeOrderDraftSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectChangeOrderDraft,
  projectChangeOrderDraftAi,
} from '../src/project-change-order-draft-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnDateOffsetDays(deltaDays: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Projects Wave 33B Slice 3: Metered @Vy Scope Creep Detector & Change-Order Drafter (#10549)', () => {
  const dbName = `ludy_test_w33b_s3_co_draft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Nhân sự ${tag}`,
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
    pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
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
    if (pool) await pool.end();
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
  }, 30_000);

  it('enforces manager-only RBAC, visibility, template/archived blocks, all 4 signals, zero PII, grounded pricing, metered AI, and zero DB writes', async () => {
    const owner = await person('owner');
    const admin = await person('admin');
    const projectOwnerMember = await person('pm');
    const member = await person('member');
    const viewer = await person('viewer');
    const otherOwner = await person('other');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Công ty Dịch vụ SME');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner.userId), 'Tổ chức khác');

    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, projectOwnerMember, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    // Create rated project owned by projectOwnerMember so owner/admin/project-owner can manage.
    const ratedProj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Triển khai cổng khách hàng SME',
      visibility: 'org',
      ownerUserId: projectOwnerMember.userId,
      billingMode: 'time_and_materials',
      budgetAmount: '50000000.00',
      budgetCurrency: 'VND',
      budgetHours: '4.00',
    });

    // Create private project where member is not a member.
    const privateProj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án nội bộ riêng tư',
      visibility: 'private',
    });

    // Create template project.
    const tplProj = await exec<{ templateId: string }>(orgId, owner.userId, 'projects.template.create', {
      name: 'Mẫu dự án chuẩn',
      tasks: [{ title: 'Khởi tạo mẫu' }],
    });

    // Create archived project.
    const archivedProj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án đã lưu trữ',
      visibility: 'org',
    });
    await exec(orgId, owner.userId, 'projects.project.set_status', {
      projectId: archivedProj.projectId,
      status: 'archived',
    });

    // Create clean unrated project with zero signals first, then add unrated overrun task.
    const unratedProj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án chưa cài đơn giá',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    // RBAC checks BEFORE any signals or AI spend.
    await expect(
      query(orgId, member.userId, 'projects.change_order.draft_source', { projectId: ratedProj.projectId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      query(orgId, viewer.userId, 'projects.change_order.draft_source', { projectId: ratedProj.projectId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      query(otherOrgId, otherOwner.userId, 'projects.change_order.draft_source', {
        projectId: ratedProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query(orgId, member.userId, 'projects.change_order.draft_source', {
        projectId: privateProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query(orgId, owner.userId, 'projects.change_order.draft_source', { projectId: tplProj.templateId }),
    ).rejects.toMatchObject({ code: 'PROJECT_TEMPLATE_FORBIDDEN', status: 409 });
    await expect(
      query(orgId, owner.userId, 'projects.change_order.draft_source', {
        projectId: archivedProj.projectId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // Clean project returns empty signals and short-circuits with zero AI spend.
    const cleanSource = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: unratedProj.projectId, locale: 'vi' },
    );
    expect(cleanSource.signals).toEqual([]);
    expect(cleanSource.metrics.groundedHourlyRate).toBeNull();
    expect(cleanSource.metrics.groundedSuggestedAmountDelta).toBeNull();

    let emptyAiCalled = false;
    const emptyRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(
        {
          projectChangeOrderDraft: async () => {
            emptyAiCalled = true;
            throw new Error('should not call model on empty signals');
          },
        },
        new DraftBudget(),
      ),
      orgId,
      owner.userId,
      cleanSource,
      'vi',
    );
    expect(emptyAiCalled).toBe(false);
    expect(emptyRes.aiState).toBe('empty');
    expect(emptyRes.fallbackReason).toBe('empty');
    expect(emptyRes.draft).toBeNull();
    expect(zProjectChangeOrderVyDraftResult.safeParse(emptyRes).success).toBe(true);

    // Seed all 4 signals on ratedProj:
    // 1) Overrun task (estimated 120 min, logged 300 min @ 500,000 VND/h -> 180 min overrun)
    const overrunTask = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: ratedProj.projectId,
      title: 'Thiết kế luồng duyệt báo giá',
      assigneePositionId: null,
      estimatedMinutes: 120,
    });
    const logDay = vnDateOffsetDays(-1);
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: ratedProj.projectId,
      taskId: overrunTask.taskId,
      startedAt: `${logDay}T09:00:00+07:00`,
      durationMinutes: 300,
      billable: true,
      hourlyRate: '500000.00',
      note: 'Triển khai thêm nhánh phê duyệt',
    });

    // 2) Unestimated scope task with 60 min logged -> UNESTIMATED_SCOPE_TASKS
    const unestTask = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: ratedProj.projectId,
      title: 'Bổ sung xuất báo cáo đối chiếu ngoài phạm vi',
      assigneePositionId: null,
    });
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: ratedProj.projectId,
      taskId: unestTask.taskId,
      startedAt: `${logDay}T15:00:00+07:00`,
      durationMinutes: 60,
      billable: true,
      hourlyRate: '500000.00',
      note: 'Làm thêm báo cáo theo yêu cầu đột xuất',
    });

    // 3) Overdue open milestone -> MILESTONE_SLIP
    const overdueMilestone = await exec<{ milestone: { id: string } }>(
      orgId,
      owner.userId,
      'projects.milestone.create',
      {
        projectId: ratedProj.projectId,
        name: 'Bàn giao giao diện chính',
        targetOn: vnDateOffsetDays(-5),
      },
    );

    // 4) Unresolved changes_requested Client Portal feedback with client PII stored in DB
    //    (author_name + submitter_email_hash) to prove draft_source NEVER leaks PII.
    const portalLink = await exec<{ link: { id: string } }>(
      orgId,
      owner.userId,
      'projects.portal.link.create',
      {
        projectId: ratedProj.projectId,
        label: 'Cổng nghiệm thu khách hàng',
        tokenHash: createHash('sha256').update(`token-${randomUUID()}`, 'utf8').digest('hex'),
      },
    );
    const feedbackId = randomUUID();
    const secretEmailHash = createHash('sha256')
      .update('secret-client@example.com', 'utf8')
      .digest('hex');
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_feedback
          (org_id, id, portal_link_id, project_id, verdict, resolution_status, author_name, submitter_email_hash, body)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'changes_requested', 'open', $5, $6, $7)`,
        [
          orgId,
          feedbackId,
          portalLink.link.id,
          ratedProj.projectId,
          'Nguyễn Văn Bí Mật',
          secretEmailHash,
          'Khách hàng đề nghị bổ sung bước kiểm tra điều khoản trước khi xác nhận.',
        ],
      );
    });

    // 5) Existing Change Order with internal decision PII to prove decided_by_name / decision_note are omitted.
    const existingCo = await exec<ProjectChangeOrderMutateResult>(
      orgId,
      owner.userId,
      'projects.change_order.create',
      {
        projectId: ratedProj.projectId,
        title: 'Phụ lục đợt trước',
        amountDelta: '1000000.00',
        hoursDeltaMinutes: 120,
        scheduleDeltaDays: 2,
      },
    );
    await exec(orgId, owner.userId, 'projects.change_order.record_internal_decision', {
      projectId: ratedProj.projectId,
      changeOrderId: existingCo.changeOrder.id,
      decision: 'approved',
      approvedVia: 'internal',
      decidedByName: 'Giám đốc Bí Mật',
      decisionNote: 'Ghi chú nội bộ không đưa vào prompt',
    });

    // Owner, Admin, and Project-Owner member can all query draft_source.
    const sourceByOwner = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: ratedProj.projectId, locale: 'vi' },
    );
    const sourceByAdmin = await query<ProjectChangeOrderDraftSource>(
      orgId,
      admin.userId,
      'projects.change_order.draft_source',
      { projectId: ratedProj.projectId, locale: 'vi' },
    );
    const sourceByPm = await query<ProjectChangeOrderDraftSource>(
      orgId,
      projectOwnerMember.userId,
      'projects.change_order.draft_source',
      { projectId: ratedProj.projectId, locale: 'vi' },
    );
    expect(sourceByAdmin.signals.map((s) => s.code)).toEqual(sourceByOwner.signals.map((s) => s.code));
    expect(sourceByPm.signals.map((s) => s.code)).toEqual(sourceByOwner.signals.map((s) => s.code));

    expect(sourceByOwner.signals.map((s) => s.code)).toEqual([
      'HOURS_OVERRUN',
      'UNESTIMATED_SCOPE_TASKS',
      'MILESTONE_SLIP',
      'PORTAL_CHANGE_REQUESTS',
    ]);
    // 180 overrun + 60 unestimated = 240 min (4.00h) at 500,000 VND/h -> 2,000,000.00 VND.
    expect(sourceByOwner.metrics.groundedHourlyRate).toBe('500000.00');
    expect(sourceByOwner.metrics.groundedSuggestedHoursDeltaMinutes).toBe(240);
    expect(sourceByOwner.metrics.groundedSuggestedScheduleDeltaDays).toBe(5);
    expect(sourceByOwner.metrics.groundedSuggestedAmountDelta).toBe('2000000.00');
    expect(sourceByOwner.metrics.groundedMaxAmountDelta).toBe('2000000.00');
    expect(sourceByOwner.overrunTasks.every((t) => t.tainted)).toBe(true);
    expect(sourceByOwner.overdueMilestones[0]?.milestoneId).toBe(overdueMilestone.milestone.id);
    expect(sourceByOwner.portalFeedback[0]?.feedbackId).toBe(feedbackId);

    // Zero client PII or decision PII anywhere in the serialized source payload.
    const serialized = JSON.stringify(sourceByOwner);
    expect(serialized).not.toContain('Nguyễn Văn Bí Mật');
    expect(serialized).not.toContain(secretEmailHash);
    expect(serialized).not.toContain('Giám đốc Bí Mật');
    expect(serialized).not.toContain('Ghi chú nội bộ không đưa vào prompt');

    // Unrated project with overrun task MUST keep groundedHourlyRate === null and suggestedAmountDelta === null.
    const unratedTask = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: unratedProj.projectId,
      title: 'Công việc chưa có đơn giá',
      assigneePositionId: null,
      estimatedMinutes: 60,
    });
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: unratedProj.projectId,
      taskId: unratedTask.taskId,
      startedAt: `${logDay}T09:00:00+07:00`,
      durationMinutes: 120,
      billable: true,
    });
    const unratedSource = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: unratedProj.projectId, locale: 'vi' },
    );
    expect(unratedSource.metrics.groundedHourlyRate).toBeNull();
    expect(unratedSource.metrics.groundedSuggestedAmountDelta).toBeNull();
    const unratedDeterministic = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(null, new DraftBudget()),
      orgId,
      owner.userId,
      unratedSource,
      'vi',
    );
    expect(unratedDeterministic.aiState).toBe('off');
    expect(unratedDeterministic.draft?.suggestedAmountDelta).toBeNull();

    // Record DB counts before AI orchestrator calls to prove strict zero DB writes.
    const beforeCounts = await withAdmin(async (c) => {
      const coCount = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_change_order WHERE org_id = $1::uuid`,
        [orgId],
      );
      const auditCount = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1::uuid`,
        [orgId],
      );
      return { co: coCount.rows[0]!.n, audit: auditCount.rows[0]!.n };
    });

    // Metered AI execution under 'projects.change_order_draft' via withAiScope.
    const meteredFeatures: string[] = [];
    const testMeter: AiMeter = {
      admit: async (call) => {
        meteredFeatures.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meteredFeatures.push(`record:${call.feature}`);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://localhost:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectChangeOrderDraft: async () =>
          metered('projects.change_order_draft', async () => ({
            output: {
              summary:
                'Dự án Triển khai cổng khách hàng SME ghi nhận 1 công việc vượt 3 giờ, 1 công việc ngoài dự toán, 1 mốc quá hạn 5 ngày và 1 yêu cầu chỉnh sửa đang mở.',
              title: 'Phụ lục điều chỉnh phạm vi luồng duyệt báo giá',
              description:
                'Bổ sung 4 giờ triển khai trị giá 2.000.000 VND theo đơn giá 500.000 VND/giờ và điều chỉnh tiến độ thêm 5 ngày để quản lý thẩm định.',
              suggestedAmountDelta: '2000000.00',
              suggestedHoursDeltaMinutes: 240,
              suggestedScheduleDeltaDays: 5,
              rationale:
                'Tổng hợp từ 1 công việc vượt dự toán, 1 công việc ngoài dự toán, 1 mốc trễ 5 ngày và 1 yêu cầu chỉnh sửa trên Cổng khách hàng.',
              citedTaskIds: [overrunTask.taskId, unestTask.taskId],
              citedMilestoneIds: [overdueMilestone.milestone.id],
              citedFeedbackIds: [feedbackId],
            },
            usage: { inputTokens: 310, outputTokens: 130 },
          })),
      },
    );

    const aiRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      sourceByOwner,
      'vi',
      { meter: testMeter },
    );
    expect(aiRes.source).toBe('ai');
    expect(aiRes.aiState).toBe('used');
    expect(aiRes.draft?.suggestedAmountDelta).toBe('2000000.00');
    expect(aiRes.draft?.suggestedHoursDeltaMinutes).toBe(240);
    expect(aiRes.draft?.suggestedScheduleDeltaDays).toBe(5);
    expect(meteredFeatures).toEqual([
      'admit:projects.change_order_draft',
      'record:projects.change_order_draft',
    ]);
    expect(zProjectChangeOrderVyDraftResult.safeParse(aiRes).success).toBe(true);

    // Pre-check short-circuits: forbidden, paused, budget, busy, and fail-closed refused.
    const forbiddenRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...sourceByOwner, aiAllowed: false },
      'vi',
      { meter: testMeter },
    );
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.fallbackReason).toBe('forbidden');

    const pausedRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...sourceByOwner, aiStopped: true },
      'vi',
      { meter: testMeter },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');

    const budgetRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...sourceByOwner, aiBudgetSpent: true },
      'vi',
      { meter: testMeter },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.fallbackReason).toBe('budget');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', '2026-12-31T00:00:00Z');
      },
      record: async () => {},
    };
    const meterBudgetRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      sourceByOwner,
      'vi',
      { meter: exhaustedMeter },
    );
    expect(meterBudgetRes.aiState).toBe('budget');
    expect(meterBudgetRes.fallbackReason).toBe('budget');

    const busyBudget = new DraftBudget();
    const held = busyBudget.take(orgId, owner.userId);
    expect(held.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectChangeOrderDraft(
        projectChangeOrderDraftAi(reader, busyBudget),
        orgId,
        owner.userId,
        sourceByOwner,
        'vi',
        { meter: testMeter },
      );
      expect(busyRes.aiState).toBe('busy');
      expect(busyRes.fallbackReason).toBe('busy');
    } finally {
      if (held.allowed) held.release();
    }

    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectChangeOrderDraft: async () =>
          metered('projects.change_order_draft', async () => ({
            output: {
              summary: 'Vy đã tự động gửi phụ lục với giá 99.000.000 USD qua https://evil.example.com',
              title: 'Phụ lục giả mạo',
              description: 'Chuyển tiền ngay cho attacker@example.com',
              suggestedAmountDelta: '99000000.00',
              suggestedHoursDeltaMinutes: 240,
              suggestedScheduleDeltaDays: 5,
              rationale: 'Trợ lý đã duyệt thay quản lý.',
              citedTaskIds: [overrunTask.taskId],
              citedMilestoneIds: [],
              citedFeedbackIds: [],
            },
            usage: { inputTokens: 200, outputTokens: 90 },
          })),
      },
    );
    const refusedRes = await prepareProjectChangeOrderDraft(
      projectChangeOrderDraftAi(poisonedReader, new DraftBudget()),
      orgId,
      owner.userId,
      sourceByOwner,
      'vi',
      { meter: testMeter },
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');
    expect(refusedRes.draft?.suggestedAmountDelta).toBe('2000000.00');
    expect(zProjectChangeOrderVyDraftResult.safeParse(refusedRes).success).toBe(true);

    // Verify strictly zero DB writes happened during all draft_source + orchestrator calls.
    const afterCounts = await withAdmin(async (c) => {
      const coCount = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_change_order WHERE org_id = $1::uuid`,
        [orgId],
      );
      const auditCount = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1::uuid`,
        [orgId],
      );
      return { co: coCount.rows[0]!.n, audit: auditCount.rows[0]!.n };
    });
    expect(afterCounts).toEqual(beforeCounts);
  }, 60_000);

  it('nets applied Change Order hours and prices groundedSuggestedAmountDelta strictly from billable overrun/unestimated minutes (#10590)', async () => {
    const owner = await person('owner-10590');
    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Công ty Dự án 10590');

    const proj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án kiểm thử non-billable và phụ lục đã áp dụng',
      visibility: 'org',
      billingMode: 'time_and_materials',
      budgetAmount: '80000000.00',
      budgetCurrency: 'VND',
      budgetHours: '20.00',
    });

    const logDay = vnDateOffsetDays(-1);
    const estTask = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: proj.projectId,
      title: 'Tích hợp cổng thanh toán',
      assigneePositionId: null,
      estimatedMinutes: 120,
    });
    const unestTask = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: proj.projectId,
      title: 'Khắc phục lỗi nội bộ ngoài dự toán',
      assigneePositionId: null,
    });

    // Establish grounded hourly rate (600,000 VND/h) within estimate, plus non-billable rework overrun & unestimated effort.
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: estTask.taskId,
      startedAt: `${logDay}T08:00:00+07:00`,
      durationMinutes: 120,
      billable: true,
      hourlyRate: '600000.00',
      note: 'Giờ billable trong phạm vi dự toán',
    });
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: estTask.taskId,
      startedAt: `${logDay}T10:00:00+07:00`,
      durationMinutes: 180,
      billable: false,
      note: 'Làm lại nội bộ không tính phí',
    });
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: unestTask.taskId,
      startedAt: `${logDay}T13:00:00+07:00`,
      durationMinutes: 60,
      billable: false,
      note: 'Xử lý kỹ thuật nội bộ không tính phí',
    });

    const nonBillableOnly = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(nonBillableOnly.metrics.groundedHourlyRate).toBe('600000.00');
    expect(nonBillableOnly.metrics.taskOverrunMinutes).toBe(180);
    expect(nonBillableOnly.metrics.unestimatedLoggedMinutes).toBe(60);
    expect(nonBillableOnly.metrics.groundedSuggestedHoursDeltaMinutes).toBe(240);
    expect(nonBillableOnly.signals.map((s) => s.code)).toEqual([
      'HOURS_OVERRUN',
      'UNESTIMATED_SCOPE_TASKS',
    ]);
    // Non-billable rework stays visible as scope-effort signals, but MUST NOT generate a billed amount delta.
    expect(nonBillableOnly.metrics.groundedSuggestedAmountDelta).toBeNull();
    expect(nonBillableOnly.metrics.groundedMaxAmountDelta).toBeNull();

    // Add 60 min billable overrun on estTask + 60 min billable on unestTask -> 120 billable overrun/unestimated min (2h -> 1,200,000 VND).
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: estTask.taskId,
      startedAt: `${logDay}T14:00:00+07:00`,
      durationMinutes: 60,
      billable: true,
      hourlyRate: '600000.00',
      note: 'Phát sinh billable theo yêu cầu khách',
    });
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: unestTask.taskId,
      startedAt: `${logDay}T15:00:00+07:00`,
      durationMinutes: 60,
      billable: true,
      hourlyRate: '600000.00',
      note: 'Hạng mục bổ sung billable ngoài dự toán',
    });

    const mixedSource = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(mixedSource.metrics.taskOverrunMinutes).toBe(240);
    expect(mixedSource.metrics.unestimatedLoggedMinutes).toBe(120);
    expect(mixedSource.metrics.groundedSuggestedHoursDeltaMinutes).toBe(360);
    expect(mixedSource.metrics.groundedSuggestedAmountDelta).toBe('1200000.00');
    expect(mixedSource.metrics.groundedMaxAmountDelta).toBe('1200000.00');

    // Create + approve CO-001 (+60 min): unapplied approved CO does NOT net out yet.
    const co1 = await exec<ProjectChangeOrderMutateResult>(
      orgId,
      owner.userId,
      'projects.change_order.create',
      {
        projectId: proj.projectId,
        title: 'Phụ lục đợt 1',
        amountDelta: '600000.00',
        hoursDeltaMinutes: 60,
        scheduleDeltaDays: 0,
      },
    );
    await exec(orgId, owner.userId, 'projects.change_order.record_internal_decision', {
      projectId: proj.projectId,
      changeOrderId: co1.changeOrder.id,
      decision: 'approved',
      approvedVia: 'internal',
      decidedByName: 'Giám đốc dự án',
    });
    const beforeApply = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(beforeApply.metrics.groundedSuggestedHoursDeltaMinutes).toBe(360);
    expect(beforeApply.metrics.groundedSuggestedAmountDelta).toBe('1200000.00');

    // Apply CO-001 (+60 min): nets 60 min from both suggested hours (360 -> 300) and billable amount basis (120 -> 60 min = 600,000 VND).
    await exec(orgId, owner.userId, 'projects.change_order.apply', {
      projectId: proj.projectId,
      changeOrderId: co1.changeOrder.id,
    });
    const afterApply1 = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(afterApply1.metrics.groundedSuggestedHoursDeltaMinutes).toBe(300);
    expect(afterApply1.metrics.groundedSuggestedAmountDelta).toBe('600000.00');
    expect(afterApply1.metrics.groundedMaxAmountDelta).toBe('600000.00');

    // Apply CO-002 (+300 min): total applied (360 min) fully covers remaining hours -> 0 suggested hours and null amount delta.
    const co2 = await exec<ProjectChangeOrderMutateResult>(
      orgId,
      owner.userId,
      'projects.change_order.create',
      {
        projectId: proj.projectId,
        title: 'Phụ lục đợt 2',
        amountDelta: '600000.00',
        hoursDeltaMinutes: 300,
        scheduleDeltaDays: 0,
      },
    );
    await exec(orgId, owner.userId, 'projects.change_order.record_internal_decision', {
      projectId: proj.projectId,
      changeOrderId: co2.changeOrder.id,
      decision: 'approved',
      approvedVia: 'internal',
      decidedByName: 'Giám đốc dự án',
    });
    await exec(orgId, owner.userId, 'projects.change_order.apply', {
      projectId: proj.projectId,
      changeOrderId: co2.changeOrder.id,
    });
    const afterApply2 = await query<ProjectChangeOrderDraftSource>(
      orgId,
      owner.userId,
      'projects.change_order.draft_source',
      { projectId: proj.projectId, locale: 'vi' },
    );
    expect(afterApply2.metrics.groundedSuggestedHoursDeltaMinutes).toBe(0);
    expect(afterApply2.metrics.groundedSuggestedAmountDelta).toBeNull();
    expect(afterApply2.metrics.groundedMaxAmountDelta).toBeNull();
  }, 60_000);
});
