// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 1 (#7717, Refs #7715; docs/plan/projects-comms-wave15g.md):
// Async Project Comms end-to-end DB tests on real PostgreSQL 17:
// 1) Auto-default #chung channel on first thread create + channel CRUD + default archive guard + duplicate slug 409.
// 2) Thread create, update (status open/resolved, pin, linkedTaskId, archive), and list filters.
// 3) Message reply, edit, soft-delete, author/admin authorization, emoji reactions toggle (+ prototype key safety), and 1-click convert_to_task.
// 4) Per-member unread count, mark_read, mute, and cross-project inbox.list (unread/mentioned/all).
// 5) @mention and reply bell notifications via kernel.notification.dispatch with zero raw message body in detail.
// 6) Private project isolation (#2604) and cross-tenant RLS isolation.
// 7) PDPL find/erase redaction, org export, and org_purge cleanup across all 4 project_comms_* tables.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLE_NAMES,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  PersonalDataErasure,
  PersonalDataResult,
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
import { ExportSealer } from '../src/export-seal.ts';
import { runOrgExport } from '../src/org-export.ts';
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
  const exportKeyBytes = randomBytes(32);
  const sealer = new ExportSealer(exportKeyBytes);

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

  async function newPerson(tag: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-comms.test`;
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
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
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

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands, orgPurgeCommand({ store })],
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

  it('auto-provisions #chung, supports channel/thread/message CRUD, reactions, convert-to-task, unread/mute, inbox & notifications', async () => {
    const owner = await newPerson('comms-owner');
    const member = await newPerson('comms-member');
    const outsider = await newPerson('comms-outsider');
    const org = await createOrg(rt, asUser(owner.userId), 'Comms Alpha');
    await inviteMember(owner.userId, org.orgId, member.email, member.userId);
    await inviteMember(owner.userId, org.orgId, outsider.email, outsider.userId);

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Du an Comms',
    });

    // 1. Thread create without channelId auto-provisions default #chung channel
    const secretBody = 'Chốt phương án giao hàng trước thứ 6 nhé @member!';
    const t1 = await exec<ProjectCommsThreadCreateResult>(owner.userId, org.orgId, 'projects.comms.thread.create', {
      projectId,
      title: 'Chốt tiến độ tuần này',
      body: secretBody,
      mentions: [member.userId],
    });
    expect(t1.thread.channelSlug).toBe('chung');
    expect(t1.thread.messageCount).toBe(1);
    expect(t1.thread.unreadCount).toBe(0);
    expect(t1.message.mentions).toEqual([member.userId]);

    // Default channel cannot be archived
    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.channel.update', {
        projectId,
        channelId: t1.thread.channelId,
        archived: true,
      }),
    ).rejects.toMatchObject({ code: 'COMMS_DEFAULT_CHANNEL_PROTECTED', status: 409 });

    // Custom channel create + duplicate slug 409
    const ch2 = await exec<ProjectCommsChannelMutateResult>(owner.userId, org.orgId, 'projects.comms.channel.create', {
      projectId,
      name: 'Thiết kế UI',
      slug: 'thiet-ke',
      description: 'Trao đổi giao diện',
    });
    expect(ch2.channel.slug).toBe('thiet-ke');
    await expect(
      exec(owner.userId, org.orgId, 'projects.comms.channel.create', {
        projectId,
        name: 'Trùng mã',
        slug: 'thiet-ke',
      }),
    ).rejects.toMatchObject({ code: 'COMMS_CHANNEL_SLUG_TAKEN', status: 409 });

    // Omitting slug generates an opaque non-PII slug instead of deriving from channel name (#7769)
    const chAuto = await exec<ProjectCommsChannelMutateResult>(owner.userId, org.orgId, 'projects.comms.channel.create', {
      projectId,
      name: 'Nguyễn Văn An - hợp đồng',
    });
    expect(chAuto.channel.slug).toMatch(/^ch-[0-9a-f]{8}$/);
    expect(chAuto.channel.slug).not.toContain('nguyen');

    // Member sees 1 unread on #chung and in cross-project inbox (mentioned)
    const chListMember = await query<ProjectCommsChannelListResult>(member.userId, org.orgId, 'projects.comms.channel.list', {
      projectId,
    });
    expect(chListMember.unreadTotal).toBe(1);

    const inboxMentioned = await query<ProjectCommsInboxListResult>(member.userId, org.orgId, 'projects.comms.inbox.list', {
      filter: 'mentioned',
    });
    expect(inboxMentioned.items.length).toBe(1);
    expect(inboxMentioned.items[0]?.threadId).toBe(t1.thread.id);
    expect(inboxMentioned.items[0]?.mentioned).toBe(true);

    // 2. Dispatch notification for posted message event and verify zero raw message body in detail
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
    expect(notifRows[0]?.user_id).toBe(member.userId);
    expect(JSON.stringify(notifRows[0]?.detail)).not.toContain('Chốt phương án');

    // 3. Member marks thread read, then replies -> owner notified with projects.comms_reply
    const readRes = await exec<ProjectCommsThreadMarkReadResult>(member.userId, org.orgId, 'projects.comms.thread.mark_read', {
      projectId,
      threadId: t1.thread.id,
    });
    expect(readRes.muted).toBe(false);

    const reply = await exec<ProjectCommsMessageCreateResult>(member.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId: t1.thread.id,
      body: 'Đã nhận, mình xử lý ngay chiều nay.',
    });
    expect(reply.thread.messageCount).toBe(2);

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
    expect(replyNotifs[0]?.user_id).toBe(owner.userId);
    expect(JSON.stringify(replyNotifs[0]?.detail)).not.toContain('Đã nhận');

    // 4. Reactions toggle (+ prototype key safety), edit, non-author edit forbidden, 1-click convert_to_task, soft-delete
    const reacted = await exec<ProjectCommsMessageMutateResult>(owner.userId, org.orgId, 'projects.comms.message.react', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      emoji: '👍',
    });
    expect(reacted.message.reactions['👍']).toEqual([owner.userId]);
    const unreacted = await exec<ProjectCommsMessageMutateResult>(owner.userId, org.orgId, 'projects.comms.message.react', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      emoji: '👍',
    });
    expect(unreacted.message.reactions['👍']).toBeUndefined();

    // Prototype key safety regression: 'constructor' must not hit Object.prototype or crash
    const protoReact = await exec<ProjectCommsMessageMutateResult>(owner.userId, org.orgId, 'projects.comms.message.react', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      emoji: 'constructor',
    });
    expect(protoReact.message.reactions['constructor']).toEqual([owner.userId]);
    const protoUnreact = await exec<ProjectCommsMessageMutateResult>(owner.userId, org.orgId, 'projects.comms.message.react', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      emoji: 'constructor',
    });
    expect(Object.hasOwn(protoUnreact.message.reactions, 'constructor')).toBe(false);

    await expect(
      exec(outsider.userId, org.orgId, 'projects.comms.message.update', {
        projectId,
        threadId: t1.thread.id,
        messageId: reply.message.id,
        body: 'Tampered',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const edited = await exec<ProjectCommsMessageMutateResult>(member.userId, org.orgId, 'projects.comms.message.update', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      body: 'Đã nhận, hoàn thành trước 17h.',
    });
    expect(edited.message.editedAt).not.toBeNull();

    const converted = await exec<ProjectCommsMessageConvertToTaskResult>(
      owner.userId,
      org.orgId,
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId: t1.thread.id,
        messageId: reply.message.id,
        title: 'Hoàn thành phương án giao hàng',
      },
    );
    expect(converted.message.linkedTaskId).toBe(converted.taskId);
    expect(converted.thread.linkedTaskId).toBe(converted.taskId);

    const resolved = await exec<ProjectCommsThreadMutateResult>(owner.userId, org.orgId, 'projects.comms.thread.update', {
      projectId,
      threadId: t1.thread.id,
      status: 'resolved',
      pinned: true,
    });
    expect(resolved.thread.status).toBe('resolved');
    expect(resolved.thread.pinned).toBe(true);

    const softDeleted = await exec<ProjectCommsMessageMutateResult>(member.userId, org.orgId, 'projects.comms.message.update', {
      projectId,
      threadId: t1.thread.id,
      messageId: reply.message.id,
      delete: true,
    });
    expect(softDeleted.message.deletedAt).not.toBeNull();
    expect(softDeleted.message.body).toBe('');

    const detail = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: t1.thread.id,
    });
    expect(detail.messages.length).toBe(2);

    // Fetching with a smaller limit returns the newest N messages in chronological order (#7769)
    const reply3 = await exec<{ message: { id: string } }>(owner.userId, org.orgId, 'projects.comms.message.create', {
      projectId,
      threadId: t1.thread.id,
      body: 'Tin nhắn thứ 3 mới nhất',
    });
    const limited = await query<ProjectCommsThreadGetResult>(owner.userId, org.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: t1.thread.id,
      limit: 2,
    });
    expect(limited.messages.map((m) => m.id)).toEqual([reply.message.id, reply3.message.id]);

    const listResolved = await query<ProjectCommsThreadListResult>(owner.userId, org.orgId, 'projects.comms.thread.list', {
      projectId,
      status: 'resolved',
    });
    expect(listResolved.threads.length).toBe(1);
  });

  it('enforces private project isolation (#2604), cross-tenant isolation, PDPL erasure, org export, and org_purge', async () => {
    const ownerA = await newPerson('comms-priv-ownerA');
    const outsiderA = await newPerson('comms-priv-outsiderA');
    const ownerB = await newPerson('comms-priv-ownerB');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Comms Private A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Comms Private B');
    await inviteMember(ownerA.userId, orgA.orgId, outsiderA.email, outsiderA.userId);

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Dự án mật',
      visibility: 'private',
    });

    const piiEmail = 'comms-pii@example.com';
    const created = await exec<ProjectCommsThreadCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.create', {
      projectId,
      title: `Hồ sơ khách hàng ${piiEmail}`,
      body: `Chi tiết liên hệ ${piiEmail}`,
      mentions: [outsiderA.userId],
    });

    // Uninvited orgA outsider cannot see the private project's thread in inbox
    const outsiderInbox = await query<ProjectCommsInboxListResult>(outsiderA.userId, orgA.orgId, 'projects.comms.inbox.list', {
      filter: 'all',
    });
    expect(outsiderInbox.items).toEqual([]);

    // Cross-org B cannot read orgA's thread
    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.comms.thread.get', {
        projectId,
        threadId: created.thread.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // PDPL find + erase redacts thread title and message body
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_projects.project_comms_thread.title' && m.rowId === created.thread.id)).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_projects.project_comms_message.body' && m.rowId === created.message.id)).toBe(true);

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_thread.title')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_message.body')?.rows).toBe(1);

    // Org export + org_purge cleans all 4 project_comms_* tables without FK violations
    expect(EXPORT_TABLE_NAMES).toContain('projects.project_comms_channel');
    expect(EXPORT_TABLE_NAMES).toContain('projects.project_comms_thread');
    expect(EXPORT_TABLE_NAMES).toContain('projects.project_comms_message');
    const generatedAt = new Date(Date.now() - 35 * DAY);
    const exp = await runOrgExport({ runtime: workerRt, store, sealer, retentionDays: 40 }, orgA.orgId, { now: () => generatedAt });
    expect(exp.parts.some((p) => p.table === 'projects.project_comms_channel')).toBe(true);
    expect(exp.parts.some((p) => p.table === 'projects.project_comms_thread')).toBe(true);
    expect(exp.parts.some((p) => p.table === 'projects.project_comms_message')).toBe(true);

    await rt.execute('kernel.org.offboard', { confirmSlug: orgA.slug }, { actor: asMfa(ownerA.userId), orgId: orgA.orgId });
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.audit_event
            SET occurred_at = $1
          WHERE org_id = $2 AND command IN ('kernel.org.offboard', 'kernel.org.export.record')`,
        [new Date(Date.now() - 32 * DAY), orgA.orgId],
      );
      await c.query('COMMIT');
    });

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'projects-wave15g-comms-test' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: orgA.orgId });

    await withAdmin(async (c) => {
      for (const tbl of [
        'ludy_projects.project_comms_read',
        'ludy_projects.project_comms_message',
        'ludy_projects.project_comms_thread',
        'ludy_projects.project_comms_channel',
      ]) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${tbl} WHERE org_id = $1`, [orgA.orgId]);
        expect(rows[0]?.n, tbl).toBe('0');
      }
    });
  });

  it('scrubs cached comms idempotency responses and redacts linked convert_to_task tasks on PDPL erasure (#8040)', async () => {
    const owner = await newPerson('comms-pdpl-owner');
    const member = await newPerson('comms-pdpl-member');
    const org = await createOrg(rt, asUser(owner.userId), 'Comms PDPL Scrub');
    await inviteMember(owner.userId, org.orgId, member.email, member.userId);

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Du an PDPL Comms',
    });

    const piiEmail = 'comms-idemp-pii@example.com';

    const kChannel = randomUUID();
    const ch = await rt.execute<ProjectCommsChannelMutateResult>(
      'projects.comms.channel.create',
      {
        projectId,
        name: `Kenh ${piiEmail}`,
        description: `Mo ta lien he ${piiEmail}`,
      },
      { actor: asUser(member.userId), orgId: org.orgId, idempotencyKey: kChannel },
    );

    const kThread = randomUUID();
    const th = await rt.execute<ProjectCommsThreadCreateResult>(
      'projects.comms.thread.create',
      {
        projectId,
        channelId: ch.channel.id,
        title: `Chu de ${piiEmail}`,
        body: `Noi dung dau tien ${piiEmail}`,
      },
      { actor: asUser(member.userId), orgId: org.orgId, idempotencyKey: kThread },
    );

    const kMsg = randomUUID();
    const reply = await rt.execute<ProjectCommsMessageCreateResult>(
      'projects.comms.message.create',
      {
        projectId,
        threadId: th.thread.id,
        body: `Tra loi chua ${piiEmail}`,
      },
      { actor: asUser(member.userId), orgId: org.orgId, idempotencyKey: kMsg },
    );

    const kReact = randomUUID();
    await rt.execute<ProjectCommsMessageMutateResult>(
      'projects.comms.message.react',
      {
        projectId,
        threadId: th.thread.id,
        messageId: reply.message.id,
        emoji: '👍',
      },
      { actor: asUser(member.userId), orgId: org.orgId, idempotencyKey: kReact },
    );

    const kConvert = randomUUID();
    const converted = await rt.execute<ProjectCommsMessageConvertToTaskResult>(
      'projects.comms.message.convert_to_task',
      {
        projectId,
        threadId: th.thread.id,
        messageId: reply.message.id,
        title: `Xu ly yeu cau ${piiEmail}`,
      },
      { actor: asUser(member.userId), orgId: org.orgId, idempotencyKey: kConvert },
    );

    // Ensure the linked task has PII in both title and description before erasure.
    await withAdmin(async (c) => {
      await c.query(
        'UPDATE ludy_kernel.task SET description = $1 WHERE org_id = $2 AND id = $3',
        [`Chi tiet cong viec cho ${piiEmail}`, org.orgId, converted.taskId],
      );
    });

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_channel.name')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_channel.description')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_thread.title')?.rows).toBe(1);
    expect(erased.erased.find((e) => e.column === 'ludy_projects.project_comms_message.body')?.rows).toBe(2);
    expect(erased.erased.find((e) => e.column === 'ludy_kernel.task.title')?.rows).toBeGreaterThanOrEqual(1);
    expect(erased.erased.find((e) => e.column === 'ludy_kernel.task.description')?.rows).toBeGreaterThanOrEqual(1);

    // Every cached idempotency_key.response across the 5 comms commands must contain zero PII, including thread.channelName.
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ key: string; command: string; response: Record<string, unknown> }>(
        'SELECT key, command, response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = ANY($2::text[])',
        [org.orgId, [kChannel, kThread, kMsg, kReact, kConvert]],
      );
      expect(rows.length).toBe(5);
      for (const row of rows) {
        const serialized = JSON.stringify(row.response);
        expect(serialized, `${row.command} cached response still contains PII`).not.toContain(piiEmail);
      }
      const byKey = new Map(rows.map((r) => [r.key, r.response as { value?: { thread?: { channelName?: string } } }]));
      expect(byKey.get(kThread)?.value?.thread?.channelName).not.toContain(piiEmail);
      expect(byKey.get(kMsg)?.value?.thread?.channelName).not.toContain(piiEmail);
      expect(byKey.get(kConvert)?.value?.thread?.channelName).not.toContain(piiEmail);

      // The linked task's title and description must have zero PII left.
      const taskRow = await c.query<{ title: string; description: string | null }>(
        'SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
        [org.orgId, converted.taskId],
      );
      expect(taskRow.rows[0]?.title).not.toContain(piiEmail);
      expect(taskRow.rows[0]?.description ?? '').not.toContain(piiEmail);
    });
  });
});
