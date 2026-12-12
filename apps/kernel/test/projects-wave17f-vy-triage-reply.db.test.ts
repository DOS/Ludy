// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17F Slice 3a (Refs #8342): DB integration tests for:
//   - projects.triage.vy_inputs bounded open tasks (<=30), active non-archived milestones (<=20), and viewer aiAllowed gate
//   - prepareProjectTriageIntakeAssist & prepareProjectIntakeReplyDraft: AI-off deterministic fallback, metered @Vy path with
//     strict milestone/task UUID allowlist enforcement (hallucinated IDs dropped!), budget fallback, counts-only PII-free runMeta
//   - #2604 private-project RLS exclusion, cross-org isolation, and optional milestoneId wiring on projects.triage.accept.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, withAiScope, type AiConfig, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectIntakeReplyDraftResult,
  zProjectTriageIntakeAssistResult,
  type ProjectMilestoneMutateResult,
  type ProjectTriageAcceptResult,
  type ProjectTriageMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectTriageVyInputsSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectIntakeReplyDraft,
  prepareProjectTriageIntakeAssist,
  projectTriageIntakeAi,
} from '../src/project-triage-intake-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TEST_AI_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:9/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

const HALLUCINATED_MS_ID = '00000000-0000-4000-8000-000000009901';
const HALLUCINATED_TASK_ID = '00000000-0000-4000-8000-000000009902';

suite('Wave 17F Slice 3a: @Vy Intake Triage Assist & Polite Vietnamese Reply Draft (Refs #8342)', () => {
  const dbName = `ludy_test_proj_vy_triage_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-vy-triage.test`;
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

  it('serves deterministic AI-off fallback, enforces strict allowlists on metered @Vy path, and denies viewer AI spend', async () => {
    const owner = await person('owner-triage');
    const viewer = await person('viewer-triage');
    const org = await createOrg(rt, asUser(owner.userId), 'Studio Triage VN');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Cổng khách hàng Mùa Thu',
    });

    const activeMs = await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId,
      name: 'Giai đoạn thanh toán',
    });
    const archivedMs = await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId,
      name: 'Cột mốc cũ đã lưu trữ',
    });
    await exec(org.orgId, owner.userId, 'projects.milestone.update', {
      projectId,
      milestoneId: archivedMs.milestone.id,
      status: 'archived',
    });

    const existingTask = await exec<{ taskId: string }>(org.orgId, owner.userId, 'projects.task.create', {
      projectId,
      title: 'Sửa lỗi thanh toán giỏ hàng không tải được trang xác nhận',
      assigneePositionId: null,
    });

    const createdTriage = await exec<ProjectTriageMutateResult>(org.orgId, owner.userId, 'projects.triage.create', {
      projectId,
      sourceType: 'manual',
      sourceId: null,
      priority: 'none',
      title: 'Khẩn cấp: lỗi thanh toán giỏ hàng không tải trang xác nhận',
      description: 'Khách phản hồi ở giai đoạn thanh toán bị dừng màn hình ngay lập tức.',
      tainted: true,
    });
    const itemId = createdTriage.item.id;

    // 1) vy_inputs loads active milestone (excluding archived) and open tasks with aiAllowed = true for owner
    const ownerSource = await query<ProjectTriageVyInputsSource>(
      org.orgId,
      owner.userId,
      'projects.triage.vy_inputs',
      { itemId },
    );
    expect(ownerSource.aiAllowed).toBe(true);
    expect(ownerSource.milestones.map((m) => m.milestoneId)).toEqual([activeMs.milestone.id]);
    expect(ownerSource.tasks.map((t) => t.taskId)).toContain(existingTask.taskId);

    // 2) AI-off deterministic triage assist + reply draft (zero mutation, zero PII in runMeta)
    const offAssist = await prepareProjectTriageIntakeAssist(
      projectTriageIntakeAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 })),
      org.orgId,
      owner.userId,
      ownerSource,
      'vi',
    );
    expect(zProjectTriageIntakeAssistResult.parse(offAssist)).toBeTruthy();
    expect(offAssist.aiState).toBe('off');
    expect(offAssist.usedAi).toBe(false);
    expect(offAssist.tainted).toBe(false);
    expect(offAssist.suggestedCategory).toBe('bug');
    expect(offAssist.suggestedPriority).toBe('urgent');
    expect(offAssist.suggestedMilestoneId).toBe(activeMs.milestone.id);
    expect(offAssist.duplicateCandidates[0]?.taskId).toBe(existingTask.taskId);
    expect(offAssist.runMeta).toEqual({
      taskCandidateCount: 1,
      milestoneCandidateCount: 1,
      usedAi: false,
    });

    const offReply = await prepareProjectIntakeReplyDraft(
      projectTriageIntakeAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 })),
      org.orgId,
      owner.userId,
      ownerSource,
      { language: 'vi', tone: 'polite' },
    );
    expect(zProjectIntakeReplyDraftResult.parse(offReply)).toBeTruthy();
    expect(offReply.aiState).toBe('off');
    expect(offReply.usedAi).toBe(false);
    expect(offReply.tainted).toBe(false);
    expect(offReply.humanApprovalRequired).toBe(true);
    expect(offReply.body).toContain('Chào anh/chị');
    expect(offReply.runMeta).toEqual({
      taskCandidateCount: 1,
      milestoneCandidateCount: 1,
      usedAi: false,
    });

    // 3) Metered @Vy path through InboxReader + AiMeter: drops hallucinated milestone & task IDs!
    let assistCalls = 0;
    let replyCalls = 0;
    const fakeMeter: AiMeter = {
      admit: async () => undefined,
      record: async () => undefined,
    };
    const reader = new InboxReader(TEST_AI_CONFIG, {
      projectTriageIntakeAssist: async () => {
        assistCalls += 1;
        return {
          output: {
            suggestedCategory: 'bug',
            suggestedPriority: 'urgent',
            suggestedMilestoneId: HALLUCINATED_MS_ID,
            duplicateCandidates: [
              { taskId: HALLUCINATED_TASK_ID, reason: 'Không tồn tại trong DB' },
              { taskId: existingTask.taskId, reason: 'Trùng trực tiếp với lỗi thanh toán đang mở.' },
            ],
            rationale: 'Yêu cầu báo lỗi thanh toán khẩn cấp và trùng một công việc đang mở.',
          },
          usage: { inputTokens: 150, outputTokens: 70 },
        };
      },
      projectIntakeReplyDraft: async () => {
        replyCalls += 1;
        return {
          output: {
            subject: 'Đã tiếp nhận phản hồi - Cổng khách hàng Mùa Thu',
            body: 'Chào anh/chị,\n\nĐội ngũ Cổng khách hàng Mùa Thu đã tiếp nhận thông tin về sự cố thanh toán giỏ hàng. Nhóm đang kiểm tra chi tiết và sẽ phản hồi sớm nhất.\n\nTrân trọng,\nĐội ngũ Cổng khách hàng Mùa Thu',
          },
          usage: { inputTokens: 110, outputTokens: 65 },
        };
      },
    });
    const aiCoworker = projectTriageIntakeAi(
      {
        projectTriageIntakeAssist: reader.projectTriageIntakeAssist.bind(reader),
        projectIntakeReplyDraft: reader.projectIntakeReplyDraft.bind(reader),
      },
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
    );

    const aiAssist = await withAiScope({ orgId: org.orgId, meter: fakeMeter }, () =>
      prepareProjectTriageIntakeAssist(aiCoworker, org.orgId, owner.userId, ownerSource, 'vi'),
    );
    expect(assistCalls).toBe(1);
    expect(zProjectTriageIntakeAssistResult.parse(aiAssist)).toBeTruthy();
    expect(aiAssist.aiState).toBe('used');
    expect(aiAssist.usedAi).toBe(true);
    expect(aiAssist.tainted).toBe(true);
    expect(aiAssist.suggestedMilestoneId).toBeNull();
    expect(aiAssist.duplicateCandidates).toHaveLength(1);
    expect(aiAssist.duplicateCandidates[0]?.taskId).toBe(existingTask.taskId);
    expect(aiAssist.duplicateCandidates[0]?.title).toBe(
      'Sửa lỗi thanh toán giỏ hàng không tải được trang xác nhận',
    );
    expect(aiAssist.runMeta).toEqual({
      taskCandidateCount: 1,
      milestoneCandidateCount: 1,
      usedAi: true,
    });

    const aiReply = await withAiScope({ orgId: org.orgId, meter: fakeMeter }, () =>
      prepareProjectIntakeReplyDraft(aiCoworker, org.orgId, owner.userId, ownerSource, {
        language: 'vi',
        tone: 'polite',
      }),
    );
    expect(replyCalls).toBe(1);
    expect(zProjectIntakeReplyDraftResult.parse(aiReply)).toBeTruthy();
    expect(aiReply.aiState).toBe('used');
    expect(aiReply.usedAi).toBe(true);
    expect(aiReply.tainted).toBe(true);
    expect(aiReply.humanApprovalRequired).toBe(true);

    // 4) Budget exhausted fallback stays deterministic and safe
    const budgetReply = await prepareProjectIntakeReplyDraft(
      projectTriageIntakeAi(
        {
          projectIntakeReplyDraft: async () => {
            throw new AiBudgetExhaustedError('projects', null);
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 60 }),
      ),
      org.orgId,
      owner.userId,
      ownerSource,
      { language: 'vi' },
    );
    expect(budgetReply.aiState).toBe('budget');
    expect(budgetReply.usedAi).toBe(false);
    expect(budgetReply.tainted).toBe(false);

    // 5) Viewer role is strictly denied AI spend (aiAllowed === false -> aiState === 'forbidden', 0 LLM calls)
    const viewerSource = await query<ProjectTriageVyInputsSource>(
      org.orgId,
      viewer.userId,
      'projects.triage.vy_inputs',
      { itemId },
    );
    expect(viewerSource.aiAllowed).toBe(false);

    const viewerAssist = await prepareProjectTriageIntakeAssist(
      aiCoworker,
      org.orgId,
      viewer.userId,
      viewerSource,
      'vi',
    );
    expect(viewerAssist.aiState).toBe('forbidden');
    expect(viewerAssist.usedAi).toBe(false);
    expect(viewerAssist.tainted).toBe(false);
    expect(assistCalls).toBe(1);

    const viewerReply = await prepareProjectIntakeReplyDraft(
      aiCoworker,
      org.orgId,
      viewer.userId,
      viewerSource,
      { language: 'vi' },
    );
    expect(viewerReply.aiState).toBe('forbidden');
    expect(viewerReply.usedAi).toBe(false);
    expect(viewerReply.tainted).toBe(false);
    expect(replyCalls).toBe(1);

    // 6) Human-confirmed accept can attach the suggested active milestone (and rejects archived milestones)
    await expect(
      exec(org.orgId, owner.userId, 'projects.triage.accept', {
        itemId,
        milestoneId: archivedMs.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_ARCHIVED', status: 409 });

    const accepted = await exec<ProjectTriageAcceptResult>(org.orgId, owner.userId, 'projects.triage.accept', {
      itemId,
      priority: offAssist.suggestedPriority,
      milestoneId: activeMs.milestone.id,
    });
    expect(accepted.item.status).toBe('accepted');
    expect(accepted.taskId).toBeTruthy();
  });

  it('enforces #2604 private-project RLS exclusion and cross-org isolation on projects.triage.vy_inputs', async () => {
    const ownerA = await person('owner-priv-a');
    const memberA = await person('member-priv-a');
    const ownerB = await person('owner-priv-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Org A Private Triage');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Org B Private Triage');
    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');

    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Dự án mật Khách hàng VIP',
        visibility: 'private',
        memberUserIds: [ownerA.userId],
      },
    );

    const created = await exec<ProjectTriageMutateResult>(orgA.orgId, ownerA.userId, 'projects.triage.create', {
      projectId: privateProjectId,
      sourceType: 'manual',
      sourceId: null,
      title: 'Yêu cầu mật từ khách VIP',
      tainted: true,
    });

    // Non-member in same org is hidden by #2604 private-project RLS -> 404
    await expect(
      query(orgA.orgId, memberA.userId, 'projects.triage.vy_inputs', { itemId: created.item.id }),
    ).rejects.toMatchObject({ code: 'TRIAGE_ITEM_NOT_FOUND', status: 404 });

    // Cross-org isolation: ownerB in orgB gets 404
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.triage.vy_inputs', { itemId: created.item.id }),
    ).rejects.toMatchObject({ code: 'TRIAGE_ITEM_NOT_FOUND', status: 404 });

    // Private project member (ownerA) reads cleanly
    const okSource = await query<ProjectTriageVyInputsSource>(
      orgA.orgId,
      ownerA.userId,
      'projects.triage.vy_inputs',
      { itemId: created.item.id },
    );
    expect(okSource.item.id).toBe(created.item.id);
    expect(okSource.aiAllowed).toBe(true);
  });
});
