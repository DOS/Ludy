// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 2 (#8656, Refs #8654): Comms 1-click message-to-task origin backlink DB tests on PG17:
// 1) Converting 2 separate messages in the same thread into Task A and Task B returns each task's
//    exact origin message (even though thread.linked_task_id only holds Task A), with <= 240 char preview.
// 2) Excludes soft-deleted messages and pending unpublished scheduled drafts (includes them once published).
// 3) Enforces viewer read access (READERS), private-project RLS isolation, and cross-org isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_COMMS_ORIGIN_PREVIEW_MAX,
  type ProjectCommsMessageConvertToTaskResult,
  type ProjectCommsMessageCreateResult,
  type ProjectCommsMessageOriginForTaskResult,
  type ProjectCommsThreadCreateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'https://issuer.comms18d2.example';
const HOUR_MS = 60 * 60 * 1000;
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 18D slice 2: comms message origin_for_task backlink (#8656)', () => {
  const dbName = `ludy_test_comms_18d2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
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

  async function newPerson(tag: string, name: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@comms18d2.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name });
    return { subject, email, userId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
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

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns exact origin message for multiple tasks converted from the same thread and truncates long previews', async () => {
    const owner = await newPerson('owner-a', 'Minh Anh');
    const member = await newPerson('member-a', 'Quốc Bảo');
    const viewer = await newPerson('viewer-a', 'Thanh Hà');
    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Comms Backlink Alpha');

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member.userId, viewer.userId],
      ),
    );

    const { projectId } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Dự án giao hàng Q4',
    });

    const createdThread = await exec<ProjectCommsThreadCreateResult>(
      owner.userId,
      orgId,
      'projects.comms.thread.create',
      {
        projectId,
        title: 'Chốt kế hoạch bàn giao tuần này',
        body: 'Cần đối chiếu bảng báo giá với khách hàng trước 15h hôm nay.',
      },
    );
    const threadId = createdThread.thread.id;
    const msgAId = createdThread.message.id;

    const longBody = `Kiểm tra kỹ biên bản nghiệm thu đợt 1 và gửi bản mềm cho kế toán: ${'chi tiết hạng mục cần rà soát '.repeat(12)}`;
    const replyB = await exec<ProjectCommsMessageCreateResult>(
      member.userId,
      orgId,
      'projects.comms.message.create',
      {
        projectId,
        threadId,
        body: longBody,
      },
    );
    const msgBId = replyB.message.id;

    // Convert message A -> Task A (also sets thread.linked_task_id = Task A)
    const convA = await exec<ProjectCommsMessageConvertToTaskResult>(
      owner.userId,
      orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId,
        messageId: msgAId,
        title: 'Đối chiếu bảng báo giá',
        linkThread: true,
      },
    );
    expect(convA.thread.linkedTaskId).toBe(convA.taskId);

    // Convert message B in the SAME thread -> Task B (thread.linked_task_id remains Task A!)
    const convB = await exec<ProjectCommsMessageConvertToTaskResult>(
      member.userId,
      orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId,
        messageId: msgBId,
        title: 'Gửi biên bản nghiệm thu cho kế toán',
        linkThread: true,
      },
    );
    expect(convB.thread.linkedTaskId).toBe(convA.taskId);
    expect(convB.taskId).not.toBe(convA.taskId);

    // Task A origin query returns msgA (readable by viewer via READERS access)
    const originsA = await query<ProjectCommsMessageOriginForTaskResult>(
      viewer.userId,
      orgId,
      'projects.comms.message.origin_for_task',
      { projectId, taskId: convA.taskId },
    );
    expect(originsA.messages).toHaveLength(1);
    expect(originsA.messages[0]).toMatchObject({
      messageId: msgAId,
      threadId,
      threadTitle: 'Chốt kế hoạch bàn giao tuần này',
      channelId: createdThread.thread.channelId,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      authorUserId: owner.userId,
      authorName: 'Minh Anh',
      bodyPreview: 'Cần đối chiếu bảng báo giá với khách hàng trước 15h hôm nay.',
    });

    // Task B origin query returns msgB with clean <= 240 char preview
    const originsB = await query<ProjectCommsMessageOriginForTaskResult>(
      viewer.userId,
      orgId,
      'projects.comms.message.origin_for_task',
      { projectId, taskId: convB.taskId },
    );
    expect(originsB.messages).toHaveLength(1);
    expect(originsB.messages[0]).toMatchObject({
      messageId: msgBId,
      threadId,
      threadTitle: 'Chốt kế hoạch bàn giao tuần này',
      channelId: createdThread.thread.channelId,
      channelSlug: 'chung',
      authorUserId: member.userId,
      authorName: 'Quốc Bảo',
    });
    expect(originsB.messages[0]!.bodyPreview.length).toBeLessThanOrEqual(PROJECT_COMMS_ORIGIN_PREVIEW_MAX);
    expect(originsB.messages[0]!.bodyPreview.endsWith('...')).toBe(true);
  });

  it('excludes soft-deleted messages and pending unpublished scheduled drafts', async () => {
    const owner = await newPerson('owner-b', 'Ngọc Lan');
    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Comms Backlink Filters');
    const { projectId } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Dự án lọc tin nhắn',
    });

    const thread = await exec<ProjectCommsThreadCreateResult>(
      owner.userId,
      orgId,
      'projects.comms.thread.create',
      {
        projectId,
        title: 'Chủ đề kiểm thử lọc',
        body: 'Tin nhắn gốc sẽ bị xóa sau khi tạo việc.',
      },
    );

    const converted = await exec<ProjectCommsMessageConvertToTaskResult>(
      owner.userId,
      orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId: thread.thread.id,
        messageId: thread.message.id,
        title: 'Việc từ tin nhắn sẽ bị xóa',
      },
    );

    // Create a pending scheduled draft linked to the same task
    const futureIso = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const scheduled = await exec<ProjectCommsMessageCreateResult>(
      owner.userId,
      orgId,
      'projects.comms.message.create',
      {
        projectId,
        threadId: thread.thread.id,
        body: 'Bản nháp hẹn giờ gửi gắn vào việc.',
        linkedTaskId: converted.taskId,
        scheduledFor: futureIso,
      },
    );

    // Before soft-delete: only the published converted message is returned (scheduled draft is excluded)
    const beforeDelete = await query<ProjectCommsMessageOriginForTaskResult>(
      owner.userId,
      orgId,
      'projects.comms.message.origin_for_task',
      { projectId, taskId: converted.taskId },
    );
    expect(beforeDelete.messages.map((m) => m.messageId)).toEqual([thread.message.id]);

    // Soft-delete the converted message -> 0 origin messages returned
    await exec(owner.userId, orgId, 'projects.comms.message.update', {
      projectId,
      threadId: thread.thread.id,
      messageId: thread.message.id,
      delete: true,
    });
    const afterDelete = await query<ProjectCommsMessageOriginForTaskResult>(
      owner.userId,
      orgId,
      'projects.comms.message.origin_for_task',
      { projectId, taskId: converted.taskId },
    );
    expect(afterDelete.messages).toEqual([]);

    // Once the scheduled draft is published ("sendNow"), it becomes visible as an origin message
    await exec(owner.userId, orgId, 'projects.comms.scheduled.update', {
      projectId,
      threadId: thread.thread.id,
      messageId: scheduled.message.id,
      sendNow: true,
    });
    const afterPublish = await query<ProjectCommsMessageOriginForTaskResult>(
      owner.userId,
      orgId,
      'projects.comms.message.origin_for_task',
      { projectId, taskId: converted.taskId },
    );
    expect(afterPublish.messages.map((m) => m.messageId)).toEqual([scheduled.message.id]);
  });

  it('enforces cross-org isolation and private-project RLS', async () => {
    const owner1 = await newPerson('owner-1', 'Tùng Lâm');
    const outsider1 = await newPerson('outsider-1', 'Người ngoài dự án');
    const owner2 = await newPerson('owner-2', 'Khác tổ chức');

    const org1 = await createOrg(rt, asUser(owner1.userId), 'Comms Iso Org 1');
    const org2 = await createOrg(rt, asUser(owner2.userId), 'Comms Iso Org 2');

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [org1.orgId, outsider1.userId],
      ),
    );

    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      owner1.userId,
      org1.orgId,
      'projects.project.create',
      {
        name: 'Dự án mật nội bộ',
        visibility: 'private',
      },
    );

    const thread = await exec<ProjectCommsThreadCreateResult>(
      owner1.userId,
      org1.orgId,
      'projects.comms.thread.create',
      {
        projectId: privateProjectId,
        title: 'Thảo luận dự án mật',
        body: 'Thông tin nhạy cảm chỉ thành viên dự án mới được thấy.',
      },
    );

    const converted = await exec<ProjectCommsMessageConvertToTaskResult>(
      owner1.userId,
      org1.orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId: privateProjectId,
        threadId: thread.thread.id,
        messageId: thread.message.id,
        title: 'Việc dự án mật',
      },
    );

    // Owner of private project sees the origin message
    const ownerRes = await query<ProjectCommsMessageOriginForTaskResult>(
      owner1.userId,
      org1.orgId,
      'projects.comms.message.origin_for_task',
      { projectId: privateProjectId, taskId: converted.taskId },
    );
    expect(ownerRes.messages).toHaveLength(1);

    // Same-org non-member outsider is blocked by private-project RLS (404)
    await expect(
      query<ProjectCommsMessageOriginForTaskResult>(
        outsider1.userId,
        org1.orgId,
        'projects.comms.message.origin_for_task',
        { projectId: privateProjectId, taskId: converted.taskId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org user is blocked by org RLS (404)
    await expect(
      query<ProjectCommsMessageOriginForTaskResult>(
        owner2.userId,
        org2.orgId,
        'projects.comms.message.origin_for_task',
        { projectId: privateProjectId, taskId: converted.taskId },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
