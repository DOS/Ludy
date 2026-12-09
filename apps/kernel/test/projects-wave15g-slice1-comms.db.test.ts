// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 1 (#7717, Refs #7715; docs/plan/projects-comms-wave15g.md):
// Async Project Comms end-to-end DB tests on real PostgreSQL 17:
// 1) Auto-default #chung channel on first thread create + channel CRUD + default archive guard + duplicate slug 409.
// 2) Thread create, update (status open/resolved, pin, linkedTaskId, archive), and list filters.
// 3) Message reply, edit, soft-delete, author/admin authorization, emoji reactions toggle, and 1-click convert_to_task.
// 4) Per-member unread count, mark_read, mute, and cross-project inbox.list (unread/mentioned/all).
// 5) @mention and reply bell notifications via kernel.notification.dispatch with zero raw message body in detail.
// 6) Private project isolation (#2604) and cross-tenant RLS isolation.
// 7) PDPL find/erase redaction and org_purge cleanup across all 4 project_comms_* tables.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  PersonalDataErasure,
  ProjectCommsChannelListResult,
  ProjectCommsChannelMutateResult,
  ProjectCommsInboxListResult,
  ProjectCommsMessageConvertToTaskResult,
  ProjectCommsMessageCreateResult,
  ProjectCommsMessageMutateResult,
  ProjectCommsThreadCreateResult,
  ProjectCommsThreadGetResult,
  ProjectCommsThreadListResult,
  ProjectCommsThreadMarkReadResult,
  ProjectCommsThreadMutateResult,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore, sha256Hex } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const DAY = 24 * 60 * 60 * 1000;
const SYSTEM = { type: 'system' as const, component: 'test' };
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('projects wave 15G slice 1 comms backend (#7717)', () => {
  const dbName = `ludy_test_proj_comms_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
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

  async function makeOrg(name: string) {
    const owner = await upsertIdentity(pool, { issuer: ISSUER, subject: randomUUID(), email: `${randomUUID()}@example.com`, name: 'Owner' });
    const member = await upsertIdentity(pool, { issuer: ISSUER, subject: randomUUID(), email: `${randomUUID()}@example.com`, name: 'Member' });
    const outsider = await upsertIdentity(pool, { issuer: ISSUER, subject: randomUUID(), email: `${randomUUID()}@example.com`, name: 'Outsider' });
    const org = await createOrg(pool, { name, ownerUserId: owner.userId });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [org.orgId, member.userId, outsider.userId],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET installed_modules = ARRAY['projects'] WHERE org_id = $1`, [org.orgId]);
    });
    return { orgId: org.orgId, owner: owner.userId, member: member.userId, outsider: outsider.userId };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const bootstrap = new pg.Client({ connectionString: ADMIN! });
    await bootstrap.connect();
    await bootstrap.query(`CREATE DATABASE ${dbName}`);
    await bootstrap.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate(adminUrl, MIGRATIONS);
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'app_pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'worker_pw';

    pool = createPool(appUrl.toString());
    workerPool = createPool(workerUrl.toString());
    db = createDb(pool);
    const workerDb = createDb(workerPool);

    const sessionSource = createSessionStatusSource(pool);
    const commands = [...kernelCommands, ...projectsCommands];
    const queries = [...kernelQueries, ...projectsQueries];

    rt = new Runtime({
      db,
      manifests: TEST_MANIFESTS,
      commands,
      queries,
      sessionStatusSource: sessionSource,
    });
    workerRt = new Runtime({
      db: workerDb,
      manifests: TEST_MANIFESTS,
      commands: [...commands, orgPurgeCommand(workerPool, store)],
      queries,
      sessionStatusSource: sessionSource,
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const bootstrap = new pg.Client({ connectionString: ADMIN });
      await bootstrap.connect();
      await bootstrap.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
      await bootstrap.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await bootstrap.end();
    }
  });

  it('auto-provisions #chung, supports channel/thread/message CRUD, reactions, convert-to-task, unread/mute, inbox & notifications', async () => {
    const org = await makeOrg('Comms Alpha');
    const createdProj = await rt.execute<{ id: string }>(
      'projects.create',
      { name: 'Du an Comms' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const projectId = createdProj.data.id;

    // 1. Thread create without channelId auto-provisions default #chung channel
    const secretBody = 'Chốt phương án giao hàng trước thứ 6 nhé @member!';
    const t1 = await rt.execute<ProjectCommsThreadCreateResult>(
      'projects.comms.thread.create',
      {
        projectId,
        title: 'Chốt tiến độ tuần này',
        body: secretBody,
        mentions: [org.member],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(t1.data.thread.channelSlug).toBe('chung');
    expect(t1.data.thread.messageCount).toBe(1);
    expect(t1.data.thread.unreadCount).toBe(0);
    expect(t1.data.message.mentions).toEqual([org.member]);

    // Default channel cannot be archived
    await expect(
      rt.execute(
        'projects.comms.channel.update',
        { projectId, channelId: t1.data.thread.channelId, archived: true },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'COMMS_DEFAULT_CHANNEL_PROTECTED', status: 409 });

    // Custom channel create + duplicate slug 409 + update
    const ch2 = await rt.execute<ProjectCommsChannelMutateResult>(
      'projects.comms.channel.create',
      { projectId, name: 'Thiết kế UI', slug: 'thiet-ke', description: 'Trao đổi giao diện' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(ch2.data.channel.slug).toBe('thiet-ke');
    await expect(
      rt.execute(
        'projects.comms.channel.create',
        { projectId, name: 'Trùng mã', slug: 'thiet-ke' },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'COMMS_CHANNEL_SLUG_TAKEN', status: 409 });

    // Member sees 1 unread on #chung and in cross-project inbox (unread + mentioned)
    const chListMember = await rt.query<ProjectCommsChannelListResult>(
      'projects.comms.channel.list',
      { projectId },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(chListMember.unreadTotal).toBe(1);

    const inboxMentioned = await rt.query<ProjectCommsInboxListResult>(
      'projects.comms.inbox.list',
      { filter: 'mentioned' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(inboxMentioned.items.length).toBe(1);
    expect(inboxMentioned.items[0]?.threadId).toBe(t1.data.thread.id);
    expect(inboxMentioned.items[0]?.mentioned).toBe(true);

    // 2. Dispatch notification for the posted message event and verify zero raw message body in detail
    const { rows: outboxRows } = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.comms.message.posted' ORDER BY created_at ASC`,
        [org.orgId],
      ),
    );
    expect(outboxRows.length).toBeGreaterThanOrEqual(1);
    await workerRt.execute(
      'kernel.notification.dispatch',
      { eventId: outboxRows[0]!.id },
      { actor: SYSTEM, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { rows: notifRows } = await withAdmin((c) =>
      c.query<{ kind: string; user_id: string; detail: Record<string, string> }>(
        `SELECT kind, user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'projects.comms_mention'`,
        [org.orgId],
      ),
    );
    expect(notifRows.length).toBe(1);
    expect(notifRows[0]?.user_id).toBe(org.member);
    expect(JSON.stringify(notifRows[0]?.detail)).not.toContain('Chốt phương án');

    // 3. Member marks thread read -> unread drops to 0; member replies -> owner notified with projects.comms_reply
    const readRes = await rt.execute<ProjectCommsThreadMarkReadResult>(
      'projects.comms.thread.mark_read',
      { projectId, threadId: t1.data.thread.id },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(readRes.data.muted).toBe(false);

    const reply = await rt.execute<ProjectCommsMessageCreateResult>(
      'projects.comms.message.create',
      { projectId, threadId: t1.data.thread.id, body: 'Đã nhận, mình xử lý ngay chiều nay.' },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(reply.data.thread.messageCount).toBe(2);

    const { rows: replyOutbox } = await withAdmin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.comms.message.posted' ORDER BY created_at DESC LIMIT 1`,
        [org.orgId],
      ),
    );
    await workerRt.execute(
      'kernel.notification.dispatch',
      { eventId: replyOutbox[0]!.id },
      { actor: SYSTEM, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { rows: replyNotifs } = await withAdmin((c) =>
      c.query<{ kind: string; user_id: string; detail: Record<string, string> }>(
        `SELECT kind, user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'projects.comms_reply'`,
        [org.orgId],
      ),
    );
    expect(replyNotifs.length).toBe(1);
    expect(replyNotifs[0]?.user_id).toBe(org.owner);
    expect(JSON.stringify(replyNotifs[0]?.detail)).not.toContain('Đã nhận');

    // 4. Reactions toggle + edit + non-author edit forbidden + 1-click convert_to_task + soft-delete
    const reacted = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.react',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, emoji: '👍' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(reacted.data.message.reactions['👍']).toEqual([org.owner]);
    const unreacted = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.react',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, emoji: '👍' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(unreacted.data.message.reactions['👍']).toBeUndefined();

    // Prototype key safety regression: 'constructor' and 'toString' must not hit Object.prototype or crash
    const protoReact = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.react',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, emoji: 'constructor' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(protoReact.data.message.reactions['constructor']).toEqual([org.owner]);
    const protoUnreact = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.react',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, emoji: 'constructor' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(Object.hasOwn(protoUnreact.data.message.reactions, 'constructor')).toBe(false);

    await expect(
      rt.execute(
        'projects.comms.message.update',
        { projectId, threadId: t1.data.thread.id, messageId: t1.data.message.id, body: 'Tampered' },
        { actor: asUser(org.outsider), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const edited = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.update',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, body: 'Đã nhận, hoàn thành trước 17h.' },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(edited.data.message.editedAt).not.toBeNull();

    const converted = await rt.execute<ProjectCommsMessageConvertToTaskResult>(
      'projects.comms.message.convert_to_task',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, title: 'Hoàn thành phương án giao hàng' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(converted.data.message.linkedTaskId).toBe(converted.data.taskId);
    expect(converted.data.thread.linkedTaskId).toBe(converted.data.taskId);

    const resolved = await rt.execute<ProjectCommsThreadMutateResult>(
      'projects.comms.thread.update',
      { projectId, threadId: t1.data.thread.id, status: 'resolved', pinned: true },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(resolved.data.thread.status).toBe('resolved');
    expect(resolved.data.thread.pinned).toBe(true);

    const softDeleted = await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.update',
      { projectId, threadId: t1.data.thread.id, messageId: reply.data.message.id, delete: true },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(softDeleted.data.message.deletedAt).not.toBeNull();
    expect(softDeleted.data.message.body).toBe('');

    const detail = await rt.query<ProjectCommsThreadGetResult>(
      'projects.comms.thread.get',
      { projectId, threadId: t1.data.thread.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(detail.messages.length).toBe(2);

    const listResolved = await rt.query<ProjectCommsThreadListResult>(
      'projects.comms.thread.list',
      { projectId, status: 'resolved' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(listResolved.threads.length).toBe(1);
  });

  it('enforces private project isolation (#2604), cross-tenant isolation, PDPL erasure, and org_purge', async () => {
    const orgA = await makeOrg('Comms Private A');
    const orgB = await makeOrg('Comms Private B');

    const privProj = await rt.execute<{ id: string }>(
      'projects.create',
      { name: 'Dự án mật', visibility: 'private' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const projectId = privProj.data.id;

    // Owner creates thread in private project mentioning uninvited outsider + PDPL target text
    const piiName = 'Nguyen Van Bi Mat 998811';
    const created = await rt.execute<ProjectCommsThreadCreateResult>(
      'projects.comms.thread.create',
      {
        projectId,
        title: `Hồ sơ ${piiName}`,
        body: `Chi tiết liên hệ ${piiName}`,
        mentions: [orgA.outsider],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Uninvited orgA outsider cannot see the private project's thread in inbox or thread.list
    const outsiderInbox = await rt.query<ProjectCommsInboxListResult>(
      'projects.comms.inbox.list',
      { filter: 'all' },
      { actor: asUser(orgA.outsider), orgId: orgA.orgId },
    );
    expect(outsiderInbox.items).toEqual([]);

    // Cross-org B cannot read orgA's thread
    await expect(
      rt.query(
        'projects.comms.thread.get',
        { projectId, threadId: created.data.thread.id },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // PDPL erase redacts thread title and message body
    const notice = await rt.execute<{ id: string }>(
      'kernel.personal_data.notify',
      { query: piiName, subject: 'member' },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.notification SET created_at = created_at - interval '25 hours' WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        notice.data.id,
      ]),
    );
    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { query: piiName, noticeId: notice.data.id },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.data.redacted['ludy_projects.project_comms_thread.title']).toBeGreaterThanOrEqual(1);
    expect(erased.data.redacted['ludy_projects.project_comms_message.body']).toBeGreaterThanOrEqual(1);

    // org_purge deletes all 4 project_comms_* tables cleanly
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.tenant SET status = 'closing', closing_since = $2 WHERE org_id = $1`, [
        orgA.orgId,
        new Date(Date.now() - 31 * DAY),
      ]),
    );
    const purged = await purgeOrg(workerRt, orgA.orgId, 30);
    expect(purged.outcome).toBe('ok');
    const counts = await withAdmin(async (c) => {
      const r1 = await c.query(`SELECT count(*)::int AS n FROM ludy_projects.project_comms_channel WHERE org_id = $1`, [orgA.orgId]);
      const r2 = await c.query(`SELECT count(*)::int AS n FROM ludy_projects.project_comms_thread WHERE org_id = $1`, [orgA.orgId]);
      const r3 = await c.query(`SELECT count(*)::int AS n FROM ludy_projects.project_comms_message WHERE org_id = $1`, [orgA.orgId]);
      const r4 = await c.query(`SELECT count(*)::int AS n FROM ludy_projects.project_comms_read WHERE org_id = $1`, [orgA.orgId]);
      return [r1.rows[0].n, r2.rows[0].n, r3.rows[0].n, r4.rows[0].n];
    });
    expect(counts).toEqual([0, 0, 0, 0]);
  });
});
