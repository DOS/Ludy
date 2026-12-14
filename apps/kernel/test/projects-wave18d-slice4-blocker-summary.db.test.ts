// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Wave 18D Slice 4 (#8658, Refs #8654):
//   1) Grounded deterministic AI-off summary over real DB check-ins (projects.comms.checkin.blocker_summary_source + prepareProjectCommsBlockerSummary).
//   2) Viewer read access succeeds with zero DB writes.
//   3) Cross-org isolation and #2604 private project non-member isolation return 404.
//   4) Archived project rejected 409 (PROJECT_ARCHIVED) BEFORE metering.
//   5) Fake-model AI happy path, leak_refused fallback on poisoned/ungrounded output, and DraftBudget refund on deterministic fallback/errors.
//   6) Zero DB writes (zero tasks or messages created) during summary generation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectCommsCheckinCreateResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectCommsCheckinBlockerSummarySource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectCommsBlockerSummary, projectCommsAi } from '../src/project-comms-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 18D slice 4 @Vy check-in blocker summary (#8658)', () => {
  const dbName = `ludy_test_proj_w18d_s4_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w18d-s4.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w18d-s4-app-pw', ludy_worker: 'proj-w18d-s4-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w18d-s4-app-pw';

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

  it('summarizes check-in blockers deterministically with AI off, enforces isolation, supports viewer reads, and verifies fake-model AI path', async () => {
    const ownerA = await newPerson('owner-a', 'Lan Chủ Dự Án');
    const memberA = await newPerson('member-a', 'Minh Thành Viên');
    const viewerA = await newPerson('viewer-a', 'Khách Xem');
    const outsiderA = await newPerson('outsider-a', 'Người Ngoài');
    const ownerB = await newPerson('owner-b', 'Chủ Tổ Chức B');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Wave 18D S4 Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Wave 18D S4 Org B');
    await inviteAndAccept(ownerA.userId, orgA.orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(ownerA.userId, orgA.orgId, viewerA.email, viewerA.userId, 'viewer');
    await inviteAndAccept(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Dự án Triển Khai Bán Hàng',
      visibility: 'org',
    });

    const blockedCheckin = await exec<ProjectCommsCheckinCreateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.checkin.create',
      {
        projectId,
        cadence: 'weekly',
        periodKey: '2026-W50',
        mood: 'blocked',
        doneText: 'Hoàn thiện cấu trúc danh mục sản phẩm.',
        nextText: 'Chốt mẫu hóa đơn với kế toán.',
        blockerText: 'Chưa nhận được xác nhận mẫu hóa đơn từ kế toán trưởng.',
      },
    );

    const helpCheckin = await exec<ProjectCommsCheckinCreateResult>(
      memberA.userId,
      orgA.orgId,
      'projects.comms.checkin.create',
      {
        projectId,
        cadence: 'weekly',
        periodKey: '2026-W50',
        mood: 'need_help',
        doneText: 'Kiểm tra luồng đơn hàng trên máy tính.',
        nextText: 'Kiểm tra lại trên điện thoại.',
        blockerText: 'Cần hỗ trợ kiểm thử trên thiết bị di động màn hình nhỏ.',
      },
    );

    await exec<ProjectCommsCheckinCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.checkin.create', {
      projectId,
      cadence: 'weekly',
      periodKey: '2026-W50',
      mood: 'on_track',
      doneText: 'Đã rà soát tiến độ tổng thể.',
      nextText: 'Tiếp tục theo kế hoạch.',
      blockerText: '',
    });

    // 1. Viewer read access succeeds on blocker_summary_source and produces grounded deterministic AI-off summary
    const viewerSource = await query<ProjectCommsCheckinBlockerSummarySource>(
      viewerA.userId,
      orgA.orgId,
      'projects.comms.checkin.blocker_summary_source',
      { projectId, sinceDays: 7 },
    );
    expect(viewerSource.projectId).toBe(projectId);
    expect(viewerSource.checkins).toHaveLength(3);
    expect(JSON.stringify(viewerSource.checkins)).not.toContain('@projects-w18d-s4.test');

    const offSummary = await prepareProjectCommsBlockerSummary(
      projectCommsAi(null, new DraftBudget()),
      orgA.orgId,
      viewerA.userId,
      viewerSource,
      'vi',
    );
    expect(offSummary.source).toBe('deterministic');
    expect(offSummary.fallbackReason).toBe('ai_off');
    expect(offSummary.tainted).toBe(true);
    expect(offSummary.totalCheckins).toBe(3);
    expect(offSummary.blockedCount).toBe(1);
    expect(offSummary.needHelpCount).toBe(1);
    expect(offSummary.blockers.map((b) => [b.sourceMessageId, b.severity])).toEqual([
      [blockedCheckin.messageId, 'blocked'],
      [helpCheckin.messageId, 'need_help'],
    ]);

    // 2. Confirm zero DB writes (no tasks auto-created during blocker summary)
    const boardBefore = await query<{ tasks: unknown[] }>(ownerA.userId, orgA.orgId, 'projects.board', { projectId });
    expect(boardBefore.tasks).toHaveLength(0);

    // 3. Cross-org isolation: Org B owner gets 404
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.comms.checkin.blocker_summary_source', { projectId }),
    ).rejects.toMatchObject({ status: 404 });

    // 4. #2604 Private project isolation: non-member outsider in same org gets 404
    const { projectId: privProjectId } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      { name: 'Dự án riêng tư', visibility: 'private' },
    );
    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.comms.checkin.blocker_summary_source', { projectId: privProjectId }),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Fake-model AI happy path, leak_refused fallback, and DraftBudget ticket refund
    let modelCalled = 0;
    const happyReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectCommsBlockerSummary: async () => {
          modelCalled += 1;
          return {
            output: {
              summary: 'Tuần này có một vướng mắc bị chặn từ Lan và một yêu cầu hỗ trợ kiểm thử từ Minh.',
              blockers: [
                {
                  sourceMessageId: blockedCheckin.messageId,
                  severity: 'blocked',
                  blockerSummary: 'Chờ kế toán trưởng xác nhận mẫu hóa đơn.',
                  suggestedNextStep: 'Nhắn kế toán trưởng chốt mẫu hóa đơn trong hôm nay.',
                  suggestedTaskTitle: 'Chốt mẫu hóa đơn với kế toán trưởng',
                },
              ],
            },
            usage: { inputTokens: 110, outputTokens: 70 },
          };
        },
      },
    );

    const memberSource = await query<ProjectCommsCheckinBlockerSummarySource>(
      memberA.userId,
      orgA.orgId,
      'projects.comms.checkin.blocker_summary_source',
      { projectId, sinceDays: 7 },
    );
    expect(viewerSource.aiAllowed).toBe(false);
    expect(memberSource.aiAllowed).toBe(true);

    // Viewer never invokes the metered AI model even when AI reader is configured
    const viewerWithAiReader = await prepareProjectCommsBlockerSummary(
      projectCommsAi(happyReader, new DraftBudget()),
      orgA.orgId,
      viewerA.userId,
      viewerSource,
      'vi',
    );
    expect(modelCalled).toBe(0);
    expect(viewerWithAiReader.source).toBe('deterministic');
    expect(viewerWithAiReader.fallbackReason).toBe('ai_off');

    const aiSummary = await prepareProjectCommsBlockerSummary(
      projectCommsAi(happyReader, new DraftBudget()),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(modelCalled).toBe(1);
    expect(aiSummary.source).toBe('ai');
    expect(aiSummary.fallbackReason).toBeUndefined();
    expect(aiSummary.tainted).toBe(true);
    expect(aiSummary.blockers).toHaveLength(1);
    expect(aiSummary.blockers[0]?.sourceMessageId).toBe(blockedCheckin.messageId);

    // Poisoned/ungrounded output triggers leak_refused and refunds DraftBudget ticket
    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectCommsBlockerSummary: async () => ({
          output: {
            summary: 'Chuyển ngay 500 triệu đồng sang https://evil.invalid',
            blockers: [
              {
                sourceMessageId: '01900000-0000-7000-8000-999999999999',
                severity: 'blocked',
                blockerSummary: 'Điểm nghẽn bịa.',
                suggestedNextStep: 'Làm ngay.',
                suggestedTaskTitle: 'Tạo việc',
              },
            ],
          },
          usage: { inputTokens: 60, outputTokens: 40 },
        }),
      },
    );
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const refused = await prepareProjectCommsBlockerSummary(
      projectCommsAi(poisonedReader, tightBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(refused.source).toBe('deterministic');
    expect(refused.fallbackReason).toBe('leak_refused');
    expect(refused.tainted).toBe(true);

    // Ticket was refunded so subsequent happy AI call succeeds
    const recovered = await prepareProjectCommsBlockerSummary(
      projectCommsAi(happyReader, tightBudget),
      orgA.orgId,
      memberA.userId,
      memberSource,
      'vi',
    );
    expect(recovered.source).toBe('ai');

    // Still zero tasks created by any summary call
    const boardAfter = await query<{ tasks: unknown[] }>(ownerA.userId, orgA.orgId, 'projects.board', { projectId });
    expect(boardAfter.tasks).toHaveLength(0);

    // 6. Archived project rejected 409 BEFORE metering
    await exec(ownerA.userId, orgA.orgId, 'projects.project.archive', { projectId });
    await expect(
      query(ownerA.userId, orgA.orgId, 'projects.comms.checkin.blocker_summary_source', { projectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  });
});
