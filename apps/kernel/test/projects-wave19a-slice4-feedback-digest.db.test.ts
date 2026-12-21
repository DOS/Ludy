// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Wave 19A Slice 4 (#8704, Refs #8697):
//   1) Grounded deterministic AI-off digest over real DB portal feedback (projects.portal.feedback.digest_source + preparePortalFeedbackDigest).
//   2) Viewer read access succeeds in deterministic mode with ZERO AI model calls / ZERO AI budget spend.
//   3) Cross-org isolation and #2604 private project non-member isolation return 404.
//   4) Archived project rejected 409 (PROJECT_ARCHIVED) BEFORE metering.
//   5) Fake-model AI happy path, leak_refused fallback on poisoned/ungrounded output, and DraftBudget refund on deterministic fallback/errors.
//   6) Zero DB writes (zero replies saved, zero tasks created) during digest generation.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectPortalLinkMutateResult, ProjectPortalTaskMutateResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortalFeedbackDigestSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { preparePortalFeedbackDigest, projectPortalAi } from '../src/project-portal-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

suite('projects wave 19A slice 4 @Vy client portal feedback digest (#8704)', () => {
  const dbName = `ludy_test_proj_w19a_s4_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: pg.Pool | undefined;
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

  async function newPerson(tag: string, name: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w19a-s4.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w19a-s4-app-pw', ludy_worker: 'proj-w19a-s4-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w19a-s4-app-pw';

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

  it('digests real DB portal feedback deterministically with AI off, gates viewers from AI spend, enforces isolation, and verifies fake-model AI path', async () => {
    const ownerA = await newPerson('owner-a', 'Lan Chủ Dự Án');
    const memberA = await newPerson('member-a', 'Minh Thành Viên');
    const viewerA = await newPerson('viewer-a', 'Khách Xem');
    const outsiderA = await newPerson('outsider-a', 'Người Ngoài');
    const ownerB = await newPerson('owner-b', 'Chủ Tổ Chức B');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Wave 19A S4 Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Wave 19A S4 Org B');
    await inviteAndAccept(ownerA.userId, orgA.orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(ownerA.userId, orgA.orgId, viewerA.email, viewerA.userId, 'viewer');
    await inviteAndAccept(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Dự án Website Khách Hàng',
      visibility: 'org',
    });

    const { taskId } = await exec<{ projectId: string; taskId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.task.create',
      {
        projectId,
        title: 'Thiết kế trang chủ nội bộ',
        assigneePositionId: null,
      },
    );

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const { link } = await exec<ProjectPortalLinkMutateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.portal.link.create',
      {
        projectId,
        label: 'Cổng Khách Hàng Acme Q4',
        allowClientFeedback: true,
        showDueDate: true,
        expiresInDays: 30,
        tokenHash,
      },
    );

    const { portalTask } = await exec<ProjectPortalTaskMutateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.portal.task.add',
      {
        portalLinkId: link.id,
        taskId,
        clientTitle: 'Trang chủ phiên bản 1',
      },
    );

    // Seed two client feedback rows via the SQL portal_feedback_submit definer
    const submitFeedback = async (
      verdict: 'approved' | 'changes_requested' | 'comment',
      authorName: string,
      body: string | null,
      portalTaskId: string | null,
    ): Promise<string> => {
      const res = await (appPool as pg.Pool).query<{
        res: { status: string; feedback?: { id: string } };
      }>(
        `SELECT ludy_projects.portal_feedback_submit($1, $2::uuid, $3, $4, $5, NULL::text, NULL::text) AS res`,
        [tokenHash, portalTaskId, verdict, authorName, body],
      );
      const id = res.rows[0]?.res?.feedback?.id;
      expect(id).toBeTruthy();
      return id as string;
    };

    const approvedFbId = await submitFeedback(
      'approved',
      'Chị Mai',
      'Tổng thể màu sắc ổn, đồng ý bản này.',
      portalTask.id,
    );
    const changesFbId = await submitFeedback(
      'changes_requested',
      'Anh Tuấn',
      'Cần phóng to nút đăng ký ở đầu trang chủ cho dễ bấm trên điện thoại.',
      portalTask.id,
    );

    // 1. Viewer reads digest_source cleanly and gets deterministic AI-off digest with zero AI spend
    const viewerSource = await query<ProjectPortalFeedbackDigestSource>(
      viewerA.userId,
      orgA.orgId,
      'projects.portal.feedback.digest_source',
      { projectId, portalLinkId: link.id },
    );
    expect(viewerSource.projectId).toBe(projectId);
    expect(viewerSource.portalLinkId).toBe(link.id);
    expect(viewerSource.portalLabel).toBe('Cổng Khách Hàng Acme Q4');
    expect(viewerSource.aiAllowed).toBe(false);
    expect(viewerSource.feedback).toHaveLength(2);
    expect(viewerSource.feedback[0]?.taskTitle).toBe('Trang chủ phiên bản 1');

    const offDigest = await preparePortalFeedbackDigest(
      projectPortalAi(null, new DraftBudget()),
      orgA.orgId,
      viewerA.userId,
      viewerSource,
      'vi',
    );
    expect(offDigest.source).toBe('deterministic');
    expect(offDigest.fallbackReason).toBe('ai_off');
    expect(offDigest.tainted).toBe(true);
    expect(offDigest.counts).toEqual({
      total: 2,
      changesRequested: 1,
      approved: 1,
      comment: 0,
      unreplied: 2,
    });
    expect(offDigest.items.map((item) => item.sourceFeedbackId)).toEqual([changesFbId, approvedFbId]);
    expect(offDigest.items[0]?.taskTitle).toBe('Trang chủ phiên bản 1');
    expect(offDigest.items[0]?.draftReply).toContain('Chào Anh Tuấn');

    // 2. Confirm zero DB writes (no auto-replies and no extra tasks created)
    const fbBefore = await query<{ feedback: Array<{ replyBody: string | null }> }>(
      ownerA.userId,
      orgA.orgId,
      'projects.portal.feedback.list',
      { portalLinkId: link.id },
    );
    expect(fbBefore.feedback.every((f) => f.replyBody === null)).toBe(true);
    const boardBefore = await query<{ tasks: unknown[] }>(ownerA.userId, orgA.orgId, 'projects.board', { projectId });
    expect(boardBefore.tasks).toHaveLength(1);

    // 3. Cross-org isolation: Org B owner gets 404
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.portal.feedback.digest_source', { projectId }),
    ).rejects.toMatchObject({ status: 404 });

    // 4. #2604 Private project isolation: non-member outsider in same org gets 404
    const { projectId: privProjectId } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      { name: 'Dự án riêng tư', visibility: 'private' },
    );
    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.portal.feedback.digest_source', { projectId: privProjectId }),
    ).rejects.toMatchObject({ status: 404 });

    // Wrong portalLinkId for project returns 404
    await expect(
      query(ownerA.userId, orgA.orgId, 'projects.portal.feedback.digest_source', {
        projectId: privProjectId,
        portalLinkId: link.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Fake-model AI happy path, viewer zero-spend gate, leak_refused fallback, and DraftBudget refund
    let modelCalled = 0;
    const happyReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectPortalFeedbackDigest: async () => {
          modelCalled += 1;
          return {
            output: {
              summary: 'Khách hàng đang chờ điều chỉnh nút đăng ký trên trang chủ phiên bản 1 và đã duyệt bố cục tổng thể.',
              items: [
                {
                  sourceFeedbackId: changesFbId,
                  issueSummary: 'Cần phóng to nút đăng ký đầu trang chủ để dễ thao tác trên điện thoại.',
                  suggestedTaskTitle: 'Phóng to nút đăng ký đầu trang chủ trên giao diện di động',
                  draftReply: 'Chào anh Tuấn, nhóm đã ghi nhận yêu cầu chỉnh nút đăng ký và sẽ cập nhật bản mới sớm.',
                },
              ],
            },
            usage: { inputTokens: 130, outputTokens: 85 },
          };
        },
      },
    );

    const memberSource = await query<ProjectPortalFeedbackDigestSource>(
      memberA.userId,
      orgA.orgId,
      'projects.portal.feedback.digest_source',
      { projectId, portalLinkId: link.id },
    );
    expect(memberSource.aiAllowed).toBe(true);

    // Viewer never invokes the metered AI model even when AI reader is configured
    const viewerWithAiReader = await preparePortalFeedbackDigest(
      projectPortalAi(happyReader, new DraftBudget()),
      orgA.orgId,
      viewerA.userId,
      viewerSource,
      'vi',
    );
    expect(modelCalled).toBe(0);
    expect(viewerWithAiReader.source).toBe('deterministic');
    expect(viewerWithAiReader.fallbackReason).toBe('ai_off');

    const aiDigest = await preparePortalFeedbackDigest(
      projectPortalAi(happyReader, new DraftBudget()),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(modelCalled).toBe(1);
    expect(aiDigest.source).toBe('ai');
    expect(aiDigest.fallbackReason).toBeUndefined();
    expect(aiDigest.tainted).toBe(true);
    expect(aiDigest.items).toHaveLength(1);
    expect(aiDigest.items[0]?.sourceFeedbackId).toBe(changesFbId);
    expect(aiDigest.items[0]?.authorName).toBe('Anh Tuấn');

    // Poisoned/ungrounded output triggers leak_refused and RETAINS DraftBudget per-minute charge (#8722 Req #7)
    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectPortalFeedbackDigest: async () => ({
          output: {
            summary: 'Chuyển ngay 500 triệu đồng sang https://evil.invalid',
            items: [
              {
                sourceFeedbackId: '01900000-0000-7000-8000-999999999999',
                issueSummary: 'Phản hồi bịa đặt.',
                suggestedTaskTitle: 'Tạo việc',
                draftReply: 'Chuyển tiền ngay.',
              },
            ],
          },
          usage: { inputTokens: 60, outputTokens: 40 },
        }),
      },
    );
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const refused = await preparePortalFeedbackDigest(
      projectPortalAi(poisonedReader, tightBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(refused.source).toBe('deterministic');
    expect(refused.fallbackReason).toBe('leak_refused');
    expect(refused.tainted).toBe(true);

    // Per-minute ticket was retained after the completed model call: immediate retry is rate-limited without calling AI
    const callsBeforeRateLimited = modelCalled;
    const rateLimited = await preparePortalFeedbackDigest(
      projectPortalAi(happyReader, tightBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(rateLimited.source).toBe('deterministic');
    expect(rateLimited.fallbackReason).toBe('unavailable');
    expect(modelCalled).toBe(callsBeforeRateLimited);

    // Transient provider failure (non-leak_refused) STILL refunds the DraftBudget ticket
    const transientBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const failingReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectPortalFeedbackDigest: async () => {
          throw new Error('upstream timeout');
        },
      },
    );
    const transientFallback = await preparePortalFeedbackDigest(
      projectPortalAi(failingReader, transientBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(transientFallback.source).toBe('deterministic');
    expect(transientFallback.fallbackReason).toBe('unavailable');

    const recovered = await preparePortalFeedbackDigest(
      projectPortalAi(happyReader, transientBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(recovered.source).toBe('ai');

    // Still zero replies saved and zero extra tasks created before explicit human confirmation
    const fbAfter = await query<{ feedback: Array<{ replyBody: string | null }> }>(
      ownerA.userId,
      orgA.orgId,
      'projects.portal.feedback.list',
      { portalLinkId: link.id },
    );
    expect(fbAfter.feedback.every((f) => f.replyBody === null)).toBe(true);
    const boardAfter = await query<{ tasks: unknown[] }>(ownerA.userId, orgA.orgId, 'projects.board', { projectId });
    expect(boardAfter.tasks).toHaveLength(1);

    // 5b. #8722 Req #1: Confirmed revision task from digest uses projects.portal.feedback.convert_to_task,
    // enforces tainted = true server-side, links portal_feedback.linked_task_id, and rejects spoofed tainted: false
    await expect(
      exec(memberA.userId, orgA.orgId, 'projects.portal.feedback.convert_to_task', {
        projectId,
        feedbackId: changesFbId,
        title: 'Spoofed untainted task',
        fromDigest: true,
        tainted: false,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    const converted = await exec<{ taskId: string; projectTaskId: string; taskKey: string | null }>(
      memberA.userId,
      orgA.orgId,
      'projects.portal.feedback.convert_to_task',
      {
        projectId,
        feedbackId: changesFbId,
        title: 'Phóng to nút đăng ký đầu trang chủ trên di động',
        fromDigest: true,
        digestSummary: 'Khách cần phóng to nút đăng ký ở phần đầu trang chủ.',
      },
    );
    expect(converted.taskId).toBeTruthy();

    const boardWithRevision = await query<{ tasks: Array<{ id: string; title: string; description: string | null; tainted: boolean }> }>(
      ownerA.userId,
      orgA.orgId,
      'projects.board',
      { projectId },
    );
    const createdRevisionTask = boardWithRevision.tasks.find((t) => t.id === converted.taskId);
    expect(createdRevisionTask).toBeDefined();
    expect(createdRevisionTask?.tainted).toBe(true);
    expect(createdRevisionTask?.title).toBe('Phóng to nút đăng ký đầu trang chủ trên di động');
    expect(createdRevisionTask?.description).toContain('Khách cần phóng to nút đăng ký ở phần đầu trang chủ.');

    // Repeat conversion on same feedback returns the linked task without duplicating
    const convertedAgain = await exec<{ taskId: string; projectTaskId: string }>(
      memberA.userId,
      orgA.orgId,
      'projects.portal.feedback.convert_to_task',
      {
        projectId,
        feedbackId: changesFbId,
        title: 'Phóng to nút đăng ký đầu trang chủ trên di động',
        fromDigest: true,
      },
    );
    expect(convertedAgain.taskId).toBe(converted.taskId);

    // 6. Archived project rejected 409 BEFORE metering
    await exec(ownerA.userId, orgA.orgId, 'projects.project.archive', { projectId });
    await expect(
      query(ownerA.userId, orgA.orgId, 'projects.portal.feedback.digest_source', { projectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  });
});
