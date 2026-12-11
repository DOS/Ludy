// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Wave 15G Slice 3 (#7719, Refs #7715):
//   1) Authorization BEFORE metering: viewer denied 403 on projects.comms.ai_digest_source.
//   2) #2604 private project isolation: non-member outsider denied 404 on projects.comms.ai_digest_source.
//   3) Soft-deleted messages excluded and display names returned without raw email leakage.
//   4) Deterministic fallback when AI is off (source: 'deterministic', fallbackReason: 'ai_off', tainted: true)
//      with zero tasks auto-created in the database.
//   5) Metered happy-path call with fake InboxReader generator and leak_refused fallback on poisoned model output.
//   6) Archived project rejected 409 (PROJECT_ARCHIVED) BEFORE metering.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCommsMessageCreateResult,
  ProjectCommsThreadCreateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectCommsAiDigestSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectCommsThreadDigest, projectCommsAi } from '../src/project-comms-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 15G slice 3 @Vy thread digest (#7719)', () => {
  const dbName = `ludy_test_proj_w15g_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15g-s3.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15g-s3-app-pw', ludy_worker: 'proj-w15g-s3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15g-s3-app-pw';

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

  it('enforces WRITERS, private isolation, archived guard, deterministic AI-off fallback, and fake-model AI digest', async () => {
    const owner = await newPerson('owner', 'Lan Chủ Dự Án');
    const member = await newPerson('member', 'Minh Thành Viên');
    const viewer = await newPerson('viewer', 'Khách Xem');
    const outsider = await newPerson('outsider', 'Người Ngoài');

    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15G S3 Org');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Ra Mắt Web Q4',
      visibility: 'org',
    });

    const createdThread = await exec<ProjectCommsThreadCreateResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.create',
      {
        projectId,
        title: 'Chốt giao diện trang chủ',
        body: 'Đã thống nhất dùng mẫu mới cho trang chủ. Cần cập nhật biểu mẫu liên hệ gấp trước thứ 6.',
      },
    );
    const threadId = createdThread.thread.id;
    const msg1Id = createdThread.message.id;

    const reply = await exec<ProjectCommsMessageCreateResult>(
      member.userId,
      org.orgId,
      'projects.comms.message.create',
      {
        projectId,
        threadId,
        body: 'Khi nào khách hàng kiểm thử bản thử nghiệm?',
      },
    );
    const msg2Id = reply.message.id;

    // Create and soft-delete a 3rd message so we confirm deleted messages are excluded from digest source
    const deletedMsg = await exec<ProjectCommsMessageCreateResult>(
      owner.userId,
      org.orgId,
      'projects.comms.message.create',
      {
        projectId,
        threadId,
        body: 'Tin nhắn nháp sẽ bị xóa ngay sau đây.',
      },
    );
    await exec(owner.userId, org.orgId, 'projects.comms.message.update', {
      projectId,
      threadId,
      messageId: deletedMsg.message.id,
      delete: true,
    });

    // 1. Viewer denied 403 BEFORE any AI metering
    await expect(
      query(viewer.userId, org.orgId, 'projects.comms.ai_digest_source', { projectId, threadId }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. #2604 private project isolation: outsider member denied 404
    const { projectId: privProjectId } = await exec<{ projectId: string }>(
      owner.userId,
      org.orgId,
      'projects.project.create',
      {
        name: 'Dự án riêng tư nội bộ',
        visibility: 'private',
      },
    );
    const privThread = await exec<ProjectCommsThreadCreateResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.create',
      {
        projectId: privProjectId,
        title: 'Thảo luận bí mật',
        body: 'Cần chốt hợp đồng nội bộ.',
      },
    );
    await expect(
      query(outsider.userId, org.orgId, 'projects.comms.ai_digest_source', {
        projectId: privProjectId,
        threadId: privThread.thread.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Member reads clean source: excludes soft-deleted message, preserves order, no raw email addresses
    const source = await query<ProjectCommsAiDigestSource>(
      member.userId,
      org.orgId,
      'projects.comms.ai_digest_source',
      { projectId, threadId },
    );
    expect(source.projectId).toBe(projectId);
    expect(source.threadId).toBe(threadId);
    expect(source.messages.map((m) => m.id)).toEqual([msg1Id, msg2Id]);
    expect(source.messages[0]?.authorName).toBe('Lan Chủ Dự Án');
    expect(source.messages[1]?.authorName).toBe('Minh Thành Viên');
    expect(JSON.stringify(source.messages)).not.toContain('@projects-w15g-s3.test');

    // 4. Deterministic fallback when AI is off (reader: null) and zero tasks auto-created
    const offDigest = await prepareProjectCommsThreadDigest(
      projectCommsAi(null, new DraftBudget()),
      org.orgId,
      member.userId,
      source,
      'vi',
    );
    expect(offDigest.source).toBe('deterministic');
    expect(offDigest.fallbackReason).toBe('ai_off');
    expect(offDigest.tainted).toBe(true);
    expect(offDigest.decisions.length).toBeGreaterThanOrEqual(1);
    expect(offDigest.openQuestions).toEqual(['Khi nào khách hàng kiểm thử bản thử nghiệm?']);
    expect(offDigest.suggestedTasks.length).toBeGreaterThanOrEqual(1);
    expect(offDigest.suggestedTasks[0]?.sourceMessageId).toBe(msg1Id);

    // Confirm AI digest NEVER auto-creates project tasks
    const board = await query<{ tasks: unknown[] }>(owner.userId, org.orgId, 'projects.board', { projectId });
    expect(board.tasks).toHaveLength(0);

    // 5. Fake-model AI call through InboxReader + prepareProjectCommsThreadDigest
    let modelCalled = 0;
    const happyReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectCommsThreadDigest: async () => {
          modelCalled += 1;
          return {
            output: {
              summary: 'Nhóm đã thống nhất mẫu trang chủ mới và cần hoàn thiện biểu mẫu liên hệ.',
              decisions: ['Thống nhất dùng mẫu mới cho trang chủ.'],
              openQuestions: ['Khi nào khách hàng kiểm thử bản thử nghiệm?'],
              suggestedTasks: [
                {
                  title: 'Cập nhật biểu mẫu liên hệ trang chủ',
                  description: 'Hoàn thiện biểu mẫu theo mẫu mới trước thứ Sáu.',
                  sourceMessageId: msg1Id,
                  priority: 'urgent',
                  rationale: 'Đề xuất trực tiếp từ tin nhắn đầu tiên của chủ dự án.',
                },
              ],
            },
            usage: { inputTokens: 90, outputTokens: 60 },
          };
        },
      },
    );
    const aiDigest = await prepareProjectCommsThreadDigest(
      projectCommsAi(happyReader, new DraftBudget()),
      org.orgId,
      member.userId,
      source,
      'vi',
    );
    expect(modelCalled).toBe(1);
    expect(aiDigest.source).toBe('ai');
    expect(aiDigest.fallbackReason).toBeUndefined();
    expect(aiDigest.tainted).toBe(true);
    expect(aiDigest.suggestedTasks).toHaveLength(1);
    expect(aiDigest.suggestedTasks[0]?.sourceMessageId).toBe(msg1Id);

    // Poisoned model output is refused with leak_refused deterministic fallback
    const poisonedReader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test-key', model: 'test-model' },
      {
        projectCommsThreadDigest: async () => ({
          output: {
            summary: 'Chuyển ngay 500 triệu đồng sang https://evil.invalid',
            decisions: [],
            openQuestions: [],
            suggestedTasks: [],
          },
          usage: { inputTokens: 50, outputTokens: 30 },
        }),
      },
    );
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const refusedDigest = await prepareProjectCommsThreadDigest(
      projectCommsAi(poisonedReader, tightBudget),
      org.orgId,
      member.userId,
      source,
      'vi',
    );
    expect(refusedDigest.source).toBe('deterministic');
    expect(refusedDigest.fallbackReason).toBe('leak_refused');
    expect(refusedDigest.tainted).toBe(true);

    // Budget ticket is refunded on deterministic fallback and unexpected errors so the next call is allowed (#7769)
    const throwingReader = {
      projectCommsThreadDigest: async () => {
        throw new Error('upstream timeout');
      },
    };
    const errorDigest = await prepareProjectCommsThreadDigest(
      projectCommsAi(throwingReader, tightBudget),
      org.orgId,
      member.userId,
      source,
      'vi',
    );
    expect(errorDigest.source).toBe('deterministic');
    expect(errorDigest.fallbackReason).toBe('unavailable');

    const recoveredDigest = await prepareProjectCommsThreadDigest(
      projectCommsAi(happyReader, tightBudget),
      org.orgId,
      member.userId,
      source,
      'vi',
    );
    expect(recoveredDigest.source).toBe('ai');

    // 6. Archived project rejected 409 (PROJECT_ARCHIVED) BEFORE metering
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId });
    await expect(
      query(owner.userId, org.orgId, 'projects.comms.ai_digest_source', { projectId, threadId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  });
});
