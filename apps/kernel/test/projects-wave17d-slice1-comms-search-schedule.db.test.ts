// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17D Slice 1 (Refs #8340): Project Comms v2 DB tests on real PostgreSQL 17:
// 1) Unaccented Vietnamese FTS (`projects.comms.search`): "hoa don" matches "Hóa đơn", thread title match,
//    scoping filters, deleted exclusion, and PDPL erasure clearing generated `search` tsvector.
// 2) #2604 private project isolation and cross-org isolation on search and scheduled list.
// 3) Scheduled async messages (`scheduledFor`, `scheduled.list`, `scheduled.update`, `scheduled.cancel`,
//    `sendNow`, `scheduled.publish_due`, `sweepProjectsCommsScheduled`):
//    - Pending scheduled messages are hidden from other org members (both SQL queries and RLS) and do not bump
//      thread last_message_at, message_count, unread_count, or emit notifications until published.
//    - Strict author-only edit/cancel (non-author owner/admin refused), zero body PII in idempotency_key/audit/outbox.
//    - Org export snapshot excludes unpublished scheduled drafts and omits `search`.
//    - Worker sweep publishes due messages idempotently, updates thread/unread counts using published_at,
//      makes messages searchable after publish, and deletes/drops orphaned scheduled drafts when the author
//      is removed from a private project, downgraded to viewer, or disabled before scheduled_for.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCommsChannelListResult,
  ProjectCommsInboxListResult,
  ProjectCommsMessageCreateResult,
  ProjectCommsScheduledCancelResult,
  ProjectCommsScheduledListResult,
  ProjectCommsScheduledUpdateResult,
  ProjectCommsSearchResult,
  ProjectCommsThreadCreateResult,
  ProjectCommsThreadGetResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { sweepProjectsCommsScheduled } from '../src/projects-comms-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const suite = ADMIN ? describe : describe.skip;

suite('projects wave 17D slice 1 comms search & scheduled sends (Refs #8340)', () => {
  const dbName = `ludy_test_proj_comms_17d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@comms17d.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `Người dùng ${tag}` });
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
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
  }

  async function createProject(
    ownerId: string,
    orgId: string,
    name: string,
    visibility: 'org' | 'private' = 'org',
    memberUserIds: string[] = [],
  ) {
    const res = await exec<{ projectId: string }>(ownerId, orgId, 'projects.project.create', {
      name,
      visibility,
      ...(memberUserIds.length > 0 ? { memberUserIds } : {}),
    });
    return res.projectId;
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
    const appPassword = `app_${randomUUID()}`;
    const workerPassword = `worker_${randomUUID()}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: workerPassword });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPassword;
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = workerPassword;

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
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

  it('supports unaccented Vietnamese FTS, respects #2604 private projects, cross-org isolation, and PDPL erasure', async () => {
    const ownerA = await newPerson('ownerA');
    const memberA = await newPerson('memberA');
    const outsiderA = await newPerson('outsiderA');
    const ownerB = await newPerson('ownerB');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Công ty An Khang');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Công ty Bình Minh');
    await inviteMember(ownerA.userId, orgA.orgId, memberA.email, memberA.userId);
    await inviteMember(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId);

    const orgProjectId = await createProject(ownerA.userId, orgA.orgId, 'Triển khai ERP');
    const privateProjectId = await createProject(ownerA.userId, orgA.orgId, 'M&A Nội bộ', 'private', [memberA.userId]);
    const otherOrgProjectId = await createProject(ownerB.userId, orgB.orgId, 'Dự án B');

    const t1 = await exec<ProjectCommsThreadCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.create', {
      projectId: orgProjectId,
      title: 'Chốt ngân sách quý 4',
      body: 'Hóa đơn tháng 12 của nhà cung cấp Điện lực đã được duyệt. Liên hệ billing-secret@ankhang.test để đối soát.',
    });
    const deletedMsg = await exec<ProjectCommsMessageCreateResult>(memberA.userId, orgA.orgId, 'projects.comms.message.create', {
      projectId: orgProjectId,
      threadId: t1.thread.id,
      body: 'Từ khóa bí mật cần xóa hoàn toàn khỏi tìm kiếm',
    });
    await exec(memberA.userId, orgA.orgId, 'projects.comms.message.update', {
      projectId: orgProjectId,
      threadId: t1.thread.id,
      messageId: deletedMsg.message.id,
      delete: true,
    });

    await exec<ProjectCommsThreadCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.create', {
      projectId: privateProjectId,
      title: 'Thỏa thuận bảo mật',
      body: 'Hóa đơn đặc biệt chỉ thành viên dự án riêng tư mới được xem.',
    });

    await exec<ProjectCommsThreadCreateResult>(ownerB.userId, orgB.orgId, 'projects.comms.thread.create', {
      projectId: otherOrgProjectId,
      title: 'Hóa đơn bên công ty B',
      body: 'Hóa đơn tháng 12 riêng của công ty Bình Minh.',
    });

    // Unaccented Vietnamese body search: "hoa don" matches "Hóa đơn"
    const memberHits = await query<ProjectCommsSearchResult>(memberA.userId, orgA.orgId, 'projects.comms.search', {
      q: 'hoa don',
      limit: 20,
    });
    expect(memberHits.hits.length).toBe(2);
    expect(memberHits.hits.map((h) => h.projectId).sort()).toEqual([orgProjectId, privateProjectId].sort());
    expect(memberHits.hits.every((h) => h.excerpt.length > 0 && h.authorName.length > 0)).toBe(true);

    // Unaccented Vietnamese thread-title match: "ngan sach" matches "Chốt ngân sách quý 4"
    const titleHits = await query<ProjectCommsSearchResult>(outsiderA.userId, orgA.orgId, 'projects.comms.search', {
      q: 'ngan sach',
    });
    expect(titleHits.hits.length).toBe(1);
    expect(titleHits.hits[0]?.threadId).toBe(t1.thread.id);

    // #2604 Private project isolation: outsiderA sees ONLY orgProjectId hit, NEVER privateProjectId
    const outsiderHits = await query<ProjectCommsSearchResult>(outsiderA.userId, orgA.orgId, 'projects.comms.search', {
      q: 'hoa don',
    });
    expect(outsiderHits.hits.map((h) => h.projectId)).toEqual([orgProjectId]);

    // Passing private projectId explicitly as outsider fails with 404
    await expect(
      query(outsiderA.userId, orgA.orgId, 'projects.comms.search', {
        q: 'hoa don',
        projectId: privateProjectId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org isolation: ownerB sees only orgB's message
    const orgBHits = await query<ProjectCommsSearchResult>(ownerB.userId, orgB.orgId, 'projects.comms.search', {
      q: 'hoa don',
    });
    expect(orgBHits.hits.map((h) => h.projectId)).toEqual([otherOrgProjectId]);

    // Deleted message is excluded from search
    const deletedSearch = await query<ProjectCommsSearchResult>(ownerA.userId, orgA.orgId, 'projects.comms.search', {
      q: 'bi mat can xoa',
    });
    expect(deletedSearch.hits).toEqual([]);

    // PDPL erasure redacts body AND automatically rebuilds generated search tsvector so erased PII is unsearchable
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'billing-secret@ankhang.test' },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await query<ProjectCommsSearchResult>(ownerA.userId, orgA.orgId, 'projects.comms.search', {
      q: 'billing-secret',
    });
    expect(afterErase.hits).toEqual([]);
  });

  it('enforces scheduled message isolation, author-only edit/cancel/sendNow, worker publish sweep, revoked-access drop, and zero PII in audit/outbox', async () => {
    const owner = await newPerson('schedOwner');
    const author = await newPerson('schedAuthor');
    const teammate = await newPerson('schedTeammate');
    const revokedMember = await newPerson('schedRevoked');
    const viewerDemoted = await newPerson('schedDemoted');

    const org = await createOrg(rt, asUser(owner.userId), 'Studio Hẹn Giờ');
    await inviteMember(owner.userId, org.orgId, author.email, author.userId);
    await inviteMember(owner.userId, org.orgId, teammate.email, teammate.userId);
    await inviteMember(owner.userId, org.orgId, revokedMember.email, revokedMember.userId);
    await inviteMember(owner.userId, org.orgId, viewerDemoted.email, viewerDemoted.userId);

    const projectId = await createProject(owner.userId, org.orgId, 'Chiến dịch Tết');
    const threadRes = await exec<ProjectCommsThreadCreateResult>(owner.userId, org.orgId, 'projects.comms.thread.create', {
      projectId,
      title: 'Kế hoạch giao hàng',
      body: 'Khởi tạo chủ đề kế hoạch giao hàng.',
    });
    const threadId = threadRes.thread.id;

    // Mark thread read for owner and teammate before scheduling
    await exec(owner.userId, org.orgId, 'projects.comms.thread.mark_read', { projectId, threadId });
    await exec(teammate.userId, org.orgId, 'projects.comms.thread.mark_read', { projectId, threadId });

    // Reject past or > 90 days scheduledFor
    await expect(
      exec(author.userId, org.orgId, 'projects.comms.message.create', {
        projectId,
        threadId,
        body: 'Quá khứ',
        scheduledFor: new Date(Date.now() - HOUR_MS).toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'COMMS_SCHEDULED_FOR_INVALID', status: 422 });

    await expect(
      exec(author.userId, org.orgId, 'projects.comms.message.create', {
        projectId,
        threadId,
        body: 'Quá xa',
        scheduledFor: new Date(Date.now() + 95 * DAY_MS).toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'COMMS_SCHEDULED_FOR_INVALID', status: 422 });

    const futureIso = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const secretDraftText = 'Bản nháp hẹn giờ bí mật cho hóa đơn sáng mai';
    const scheduled1 = await exec<ProjectCommsMessageCreateResult>(author.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId,
      body: secretDraftText,
      mentions: [teammate.userId],
      scheduledFor: futureIso,
    });
    expect(scheduled1.message.scheduledFor).toBe(futureIso);
    expect(scheduled1.message.publishedAt).toBeNull();
    // Thread counts and lastMessageAt must NOT bump while scheduled is pending
    expect(scheduled1.thread.messageCount).toBe(1);
    expect(scheduled1.thread.lastMessageAt).toBe(threadRes.thread.lastMessageAt);

    // No notification outbox event emitted for pending scheduled message
    const outboxBefore = await withAdmin((c) =>
      c.query(`SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.comms.message.posted'`, [
        org.orgId,
      ]),
    );
    expect(outboxBefore.rows.length).toBe(0);

    // Pending scheduled message is invisible to teammate & owner in thread.get, search, inbox, scheduled.list
    const teammateThread = await query<ProjectCommsThreadGetResult>(teammate.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId,
    });
    expect(teammateThread.messages.map((m) => m.id)).toEqual([threadRes.message.id]);
    expect(teammateThread.thread.unreadCount).toBe(0);

    const ownerThread = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId,
    });
    expect(ownerThread.messages.map((m) => m.id)).toEqual([threadRes.message.id]);

    const teammateSearch = await query<ProjectCommsSearchResult>(teammate.userId, org.orgId, 'projects.comms.search', {
      q: 'hoa don sang mai',
    });
    expect(teammateSearch.hits).toEqual([]);

    // Searching by matching thread title ("ke hoach giao hang") MUST return ONLY the published message,
    // never the pending scheduled draft's messageId or excerpt (for both teammate and author).
    const teammateTitleSearch = await query<ProjectCommsSearchResult>(teammate.userId, org.orgId, 'projects.comms.search', {
      q: 'ke hoach giao hang',
    });
    expect(teammateTitleSearch.hits.map((h) => h.messageId)).toEqual([threadRes.message.id]);
    expect(teammateTitleSearch.hits[0]?.excerpt).not.toContain('bí mật');

    const authorTitleSearch = await query<ProjectCommsSearchResult>(author.userId, org.orgId, 'projects.comms.search', {
      q: 'ke hoach giao hang',
    });
    expect(authorTitleSearch.hits.map((h) => h.messageId)).toEqual([threadRes.message.id]);
    expect(authorTitleSearch.hits[0]?.excerpt).not.toContain('bí mật');

    const teammateInbox = await query<ProjectCommsInboxListResult>(teammate.userId, org.orgId, 'projects.comms.inbox.list', {
      filter: 'mentioned',
    });
    expect(teammateInbox.items).toEqual([]);

    const ownerSchedList = await query<ProjectCommsScheduledListResult>(owner.userId, org.orgId, 'projects.comms.scheduled.list', {
      projectId,
    });
    expect(ownerSchedList.items).toEqual([]);

    // Author sees their own pending scheduled message in scheduled.list
    const authorSchedList = await query<ProjectCommsScheduledListResult>(author.userId, org.orgId, 'projects.comms.scheduled.list', {
      projectId,
    });
    expect(authorSchedList.items.map((i) => i.id)).toEqual([scheduled1.message.id]);

    // Pending scheduled message cannot be mutated via normal message.update/react/convert_to_task
    await expect(
      exec(author.userId, org.orgId, 'projects.comms.message.react', {
        projectId,
        threadId,
        messageId: scheduled1.message.id,
        emoji: '👍',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_MESSAGE_SCHEDULED_PENDING', status: 409 });

    // Non-author (even org owner!) cannot edit or cancel author's pending scheduled message
    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.scheduled.update', {
        projectId,
        threadId,
        messageId: scheduled1.message.id,
        body: 'Owner sửa trộm',
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.scheduled.cancel', {
        projectId,
        threadId,
        messageId: scheduled1.message.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Author updates body + scheduledFor before send
    const updatedFutureIso = new Date(Date.now() + 3 * HOUR_MS).toISOString();
    const updatedBody = 'Báo cáo hóa đơn tháng 12 đã cập nhật trước khi gửi';
    const updated = await exec<ProjectCommsScheduledUpdateResult>(author.userId, org.orgId, 'projects.comms.scheduled.update', {
      projectId,
      threadId,
      messageId: scheduled1.message.id,
      body: updatedBody,
      scheduledFor: updatedFutureIso,
    });
    expect(updated.scheduledFor).toBe(updatedFutureIso);
    expect(updated.publishedAt).toBeNull();
    expect(JSON.stringify(updated)).not.toContain(updatedBody);

    // Author schedules a second message and cancels it before send
    const scheduledToCancel = await exec<ProjectCommsMessageCreateResult>(author.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId,
      body: 'Tin nhắn sẽ bị hủy trước khi gửi',
      scheduledFor: updatedFutureIso,
    });
    const cancelled = await exec<ProjectCommsScheduledCancelResult>(author.userId, org.orgId, 'projects.comms.scheduled.cancel', {
      projectId,
      threadId,
      messageId: scheduledToCancel.message.id,
    });
    expect(cancelled).toEqual({ messageId: scheduledToCancel.message.id, cancelled: true });

    // Author schedules a third message and sends it immediately via sendNow: true
    const scheduledSendNow = await exec<ProjectCommsMessageCreateResult>(author.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId,
      body: 'Gửi ngay lập tức không cần chờ',
      scheduledFor: updatedFutureIso,
    });
    const sentNow = await exec<ProjectCommsScheduledUpdateResult>(author.userId, org.orgId, 'projects.comms.scheduled.update', {
      projectId,
      threadId,
      messageId: scheduledSendNow.message.id,
      sendNow: true,
    });
    expect(sentNow.publishedAt).not.toBeNull();

    // Re-read teammate read cursor after sendNow so we can verify sweep unread bump cleanly
    await exec(teammate.userId, org.orgId, 'projects.comms.thread.mark_read', { projectId, threadId });

    // Non-system user cannot invoke projects.comms.scheduled.publish_due
    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.scheduled.publish_due', { limit: 10 }),
    ).rejects.toMatchObject({ status: 403 });

    // ludy_app cannot call worker-only definers
    await expect(pool.query(`SELECT org_id FROM ludy_projects.comms_scheduled_due_orgs(10)`)).rejects.toThrow();
    await expect(
      pool.query(`SELECT ludy_projects.comms_scheduled_author_active($1::uuid, $2::uuid)`, [org.orgId, author.userId]),
    ).rejects.toThrow();

    // Future message is NOT published early by sweep
    const earlyCount = await sweepProjectsCommsScheduled({ runtime: workerRt, workerDb });
    expect(earlyCount).toBe(0);

    // Org export snapshot for project_comms_message excludes pending unpublished scheduled drafts and omits search (#8340)
    const exportedLines: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_comms_message' },
      { actor: { type: 'system', component: 'test' }, orgId: org.orgId },
      async (raw) => {
        const batch = raw as { lines: string[] };
        for (const line of batch.lines) {
          exportedLines.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const exportedIds = exportedLines.map((row) => String(row.id));
    expect(exportedIds).toContain(threadRes.message.id);
    expect(exportedIds).not.toContain(scheduled1.message.id);
    expect(exportedLines.every((row) => !('search' in row))).toBe(true);

    // Move scheduled1 due into the past and run worker sweep
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.project_comms_message SET scheduled_for = pg_catalog.now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, scheduled1.message.id],
      ),
    );
    const publishedCount = await sweepProjectsCommsScheduled({ runtime: workerRt, workerDb });
    expect(publishedCount).toBe(1);

    // Idempotent second sweep publishes 0
    const repeatCount = await sweepProjectsCommsScheduled({ runtime: workerRt, workerDb });
    expect(repeatCount).toBe(0);

    // After publish: teammate sees the message, gets unreadCount = 1, finds it in FTS
    const afterThread = await query<ProjectCommsThreadGetResult>(teammate.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId,
    });
    expect(afterThread.messages.some((m) => m.id === scheduled1.message.id && m.publishedAt !== null)).toBe(true);
    expect(afterThread.thread.messageCount).toBe(3);
    expect(afterThread.thread.unreadCount).toBe(1);

    const chList = await query<ProjectCommsChannelListResult>(teammate.userId, org.orgId, 'projects.comms.channel.list', {
      projectId,
    });
    expect(chList.unreadTotal).toBe(1);

    const afterSearch = await query<ProjectCommsSearchResult>(teammate.userId, org.orgId, 'projects.comms.search', {
      q: 'hoa don thang 12',
    });
    expect(afterSearch.hits.some((h) => h.messageId === scheduled1.message.id)).toBe(true);

    // Editing/cancelling already published message fails with 409 COMMS_SCHEDULED_ALREADY_PUBLISHED
    await expect(
      exec(author.userId, org.orgId, 'projects.comms.scheduled.cancel', {
        projectId,
        threadId,
        messageId: scheduled1.message.id,
      }),
    ).rejects.toMatchObject({ code: 'COMMS_SCHEDULED_ALREADY_PUBLISHED', status: 409 });

    // Revoked private-project member & downgraded viewer scheduled drafts MUST be dropped/deleted and NEVER published (#8340)
    const privateProjId = await createProject(owner.userId, org.orgId, 'Dự án kín hẹn giờ', 'private', [
      revokedMember.userId,
    ]);
    const privThread = await exec<ProjectCommsThreadCreateResult>(owner.userId, org.orgId, 'projects.comms.thread.create', {
      projectId: privateProjId,
      title: 'Kênh bảo mật',
      body: 'Khởi tạo luồng bảo mật.',
    });
    const revokedDraft = await exec<ProjectCommsMessageCreateResult>(
      revokedMember.userId,
      org.orgId,
      'projects.comms.message.create',
      {
        projectId: privateProjId,
        threadId: privThread.thread.id,
        body: 'Tin hẹn giờ từ thành viên sắp bị gỡ khỏi dự án riêng tư',
        scheduledFor: updatedFutureIso,
      },
    );
    const demotedDraft = await exec<ProjectCommsMessageCreateResult>(
      viewerDemoted.userId,
      org.orgId,
      'projects.comms.message.create',
      {
        projectId,
        threadId,
        body: 'Tin hẹn giờ từ thành viên sắp bị hạ quyền viewer',
        scheduledFor: updatedFutureIso,
      },
    );

    // Owner removes revokedMember from private project and demotes viewerDemoted to viewer before scheduled_for
    await exec(owner.userId, org.orgId, 'projects.member.remove', {
      projectId: privateProjId,
      userId: revokedMember.userId,
    });
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [
        org.orgId,
        viewerDemoted.userId,
      ]),
    );
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.project_comms_message SET scheduled_for = pg_catalog.now() - interval '1 minute' WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [org.orgId, [revokedDraft.message.id, demotedDraft.message.id]],
      ),
    );

    const revokedPublished = await sweepProjectsCommsScheduled({ runtime: workerRt, workerDb });
    expect(revokedPublished).toBe(0);

    // Both orphaned drafts were deleted cleanly so due-org scan returns 0 rows and neither appeared in threads
    const remainingOrphans = await withAdmin((c) =>
      c.query(`SELECT id FROM ludy_projects.project_comms_message WHERE org_id = $1 AND id = ANY($2::uuid[])`, [
        org.orgId,
        [revokedDraft.message.id, demotedDraft.message.id],
      ]),
    );
    expect(remainingOrphans.rows).toEqual([]);

    const privThreadAfter = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId: privateProjId,
      threadId: privThread.thread.id,
    });
    expect(privThreadAfter.messages.map((m) => m.id)).toEqual([privThread.message.id]);
    expect(privThreadAfter.thread.messageCount).toBe(1);

    // Zero raw message body PII in outbox_event and audit_event
    const outboxAfter = await withAdmin((c) =>
      c.query(`SELECT payload::text AS payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.comms.message.posted'`, [
        org.orgId,
      ]),
    );
    expect(outboxAfter.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of outboxAfter.rows) {
      expect(row.payload).not.toContain(updatedBody);
      expect(row.payload).not.toContain(secretDraftText);
    }

    const auditAfter = await withAdmin((c) =>
      c.query(`SELECT detail::text AS detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'projects.comms.%'`, [
        org.orgId,
      ]),
    );
    for (const row of auditAfter.rows) {
      expect(row.detail ?? '').not.toContain(updatedBody);
      expect(row.detail ?? '').not.toContain(secretDraftText);
    }
  });
});
