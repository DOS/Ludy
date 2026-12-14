// SPDX-License-Identifier: AGPL-3.0-only
// #8689 Comms backlink follow-ups: PG17 DB tests for projects.comms.thread.get window read
// around >200-old messages, missing/deleted/scheduled/cross-thread/cross-project fallback,
// and cross-org / private-project RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCommsMessageCreateResult,
  ProjectCommsThreadCreateResult,
  ProjectCommsThreadGetResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

suite('projects #8689 comms thread window read around >200-old message', () => {
  const dbName = `ludy_test_proj_8689_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-8689.test`;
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
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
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

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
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

  it('windows around >200-old messages, flags missing/deleted/unpublished/cross-scope targets, and enforces RLS', async () => {
    const ownerA = await newPerson('owner-a');
    const memberA = await newPerson('member-a');
    const ownerB = await newPerson('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Window Org A');
    await inviteMember(ownerA.userId, orgA.orgId, memberA.email, memberA.userId);
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Window Org B');

    const { projectId: proj1 } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Du an Window 215',
    });
    const { projectId: privateProj } = await exec<{ projectId: string }>(
      ownerA.userId,
      orgA.orgId,
      'projects.project.create',
      {
        name: 'Du an Rieng Tu',
        visibility: 'private',
      },
    );

    const t1 = await exec<ProjectCommsThreadCreateResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.create', {
      projectId: proj1,
      title: 'Chu de dai 215 tin nhan',
      body: 'Tin nhan #1 mo dau chu de',
    });

    // Seed 213 older messages (#1..#213) in 2026-12-01 with microsecond timestamps so
    // t1.message (#214) and latestReply (#215) sit strictly at the end without mutating created_at.
    const bulkIds = await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_comms_message
           (org_id, project_id, thread_id, author_user_id, body, created_at, updated_at)
         SELECT $1::uuid,
                $2::uuid,
                $3::uuid,
                $4::uuid,
                'Tin nhan thu #' || gs::text,
                timestamptz '2026-12-01T00:00:00.000000Z' + (gs * interval '1 second') + interval '123 microseconds',
                timestamptz '2026-12-01T00:00:00.000000Z' + (gs * interval '1 second') + interval '123 microseconds'
           FROM generate_series(1, 213) AS gs`,
        [orgA.orgId, proj1, t1.thread.id, ownerA.userId],
      );
      const ordered = await c.query<{ id: string }>(
        `SELECT id
           FROM ludy_projects.project_comms_message
          WHERE org_id = $1::uuid
            AND thread_id = $2::uuid
            AND id <> $3::uuid
          ORDER BY created_at ASC, id ASC`,
        [orgA.orgId, t1.thread.id, t1.message.id],
      );
      return ordered.rows.map((r) => r.id);
    });

    const latestReply = await exec<ProjectCommsMessageCreateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.message.create',
      {
        projectId: proj1,
        threadId: t1.thread.id,
        body: 'Tin nhan thu #215 moi nhat',
      },
    );

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_comms_thread
            SET message_count = 215
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA.orgId, t1.thread.id],
      );
    });

    // Ordered list of all 215 message IDs: index 0 = #1, index 4 = #5, index 213 = #214, index 214 = #215.
    const allIds = [...bulkIds, t1.message.id, latestReply.message.id];
    expect(allIds).toHaveLength(215);

    const msg5Id = allIds[4]!;
    const msg6Id = allIds[5]!;
    const msg110Id = allIds[109]!;
    const msg214Id = allIds[213]!;
    const msg215Id = allIds[214]!;

    // Bookmark message #5 so we also verify bookmarks load for windowed slices.
    await exec(ownerA.userId, orgA.orgId, 'projects.comms.bookmark_add', {
      projectId: proj1,
      threadId: t1.thread.id,
      messageId: msg5Id,
    });

    // 1. Default read (no aroundMessageId, limit 200) returns latest 200 (#16..#215) in chronological order.
    const defaultRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200 },
    );
    expect(defaultRead.messages).toHaveLength(200);
    expect(defaultRead.messages[0]?.id).toBe(allIds[15]);
    expect(defaultRead.messages[199]?.id).toBe(msg215Id);
    expect(defaultRead.messages.some((m) => m.id === msg5Id)).toBe(false);
    expect(defaultRead.windowedAroundMessageId).toBeNull();
    expect(defaultRead.targetMessageMissing).toBe(false);

    // 2. aroundMessageId inside latest 200 returns normal latest-200 view (windowedAroundMessageId = null).
    const recentTargetRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: msg215Id },
    );
    expect(recentTargetRead.messages).toHaveLength(200);
    expect(recentTargetRead.messages[199]?.id).toBe(msg215Id);
    expect(recentTargetRead.windowedAroundMessageId).toBeNull();
    expect(recentTargetRead.targetMessageMissing).toBe(false);

    // 3. aroundMessageId on message #5 (>200 older than latest) returns bounded chronological window
    //    containing #1..#4 (4 before) + #5 + #6..#104 (99 after) = 104 messages (<= 200), with bookmark metadata.
    const windowAround5 = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: msg5Id },
    );
    expect(windowAround5.windowedAroundMessageId).toBe(msg5Id);
    expect(windowAround5.targetMessageMissing).toBe(false);
    expect(windowAround5.messages.length).toBeLessThanOrEqual(200);
    expect(windowAround5.messages).toHaveLength(104);
    expect(windowAround5.messages.map((m) => m.id)).toEqual(allIds.slice(0, 104));
    expect(windowAround5.messages.find((m) => m.id === msg5Id)?.bookmarked).toBe(true);

    // 4. Symmetric centered window with limit=50 around message #110 (25 before + target + 24 after = 50).
    const windowAround110 = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 50, aroundMessageId: msg110Id },
    );
    expect(windowAround110.windowedAroundMessageId).toBe(msg110Id);
    expect(windowAround110.targetMessageMissing).toBe(false);
    expect(windowAround110.messages).toHaveLength(50);
    expect(windowAround110.messages.map((m) => m.id)).toEqual(allIds.slice(109 - 25, 109 + 1 + 24));

    // 5. Soft-deleted old message (#6) and soft-deleted recent message (#214) both return targetMessageMissing=true.
    await exec(ownerA.userId, orgA.orgId, 'projects.comms.message.update', {
      projectId: proj1,
      threadId: t1.thread.id,
      messageId: msg6Id,
      delete: true,
    });
    await exec(ownerA.userId, orgA.orgId, 'projects.comms.message.update', {
      projectId: proj1,
      threadId: t1.thread.id,
      messageId: msg214Id,
      delete: true,
    });

    const deletedOldRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: msg6Id },
    );
    expect(deletedOldRead.windowedAroundMessageId).toBeNull();
    expect(deletedOldRead.targetMessageMissing).toBe(true);
    expect(deletedOldRead.messages).toHaveLength(200);
    expect(deletedOldRead.messages[199]?.id).toBe(msg215Id);

    const deletedRecentRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: msg214Id },
    );
    expect(deletedRecentRead.windowedAroundMessageId).toBeNull();
    expect(deletedRecentRead.targetMessageMissing).toBe(true);
    expect(deletedRecentRead.messages).toHaveLength(200);

    // 6. Pending scheduled (unpublished) message returns targetMessageMissing=true and is not leaked.
    const scheduled = await exec<ProjectCommsMessageCreateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.message.create',
      {
        projectId: proj1,
        threadId: t1.thread.id,
        body: 'Tin nhan hen gio chua phat hanh',
        scheduledFor: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
    );
    const scheduledTargetRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: scheduled.message.id },
    );
    expect(scheduledTargetRead.windowedAroundMessageId).toBeNull();
    expect(scheduledTargetRead.targetMessageMissing).toBe(true);
    expect(scheduledTargetRead.messages.some((m) => m.id === scheduled.message.id)).toBe(false);

    // 7. Cross-thread and cross-project aroundMessageId return targetMessageMissing=true with zero leak.
    const otherThread = await exec<ProjectCommsThreadCreateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.create',
      {
        projectId: proj1,
        title: 'Chu de khac',
        body: 'Tin nhan thuoc chu de khac',
      },
    );
    const crossThreadRead = await query<ProjectCommsThreadGetResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: otherThread.message.id },
    );
    expect(crossThreadRead.windowedAroundMessageId).toBeNull();
    expect(crossThreadRead.targetMessageMissing).toBe(true);
    expect(crossThreadRead.messages.some((m) => m.id === otherThread.message.id)).toBe(false);

    const privThread = await exec<ProjectCommsThreadCreateResult>(
      ownerA.userId,
      orgA.orgId,
      'projects.comms.thread.create',
      {
        projectId: privateProj,
        title: 'Bi mat du an rieng tu',
        body: 'Noi dung bi mat khong duoc ro ri',
      },
    );
    const crossProjectRead = await query<ProjectCommsThreadGetResult>(
      memberA.userId,
      orgA.orgId,
      'projects.comms.thread.get',
      { projectId: proj1, threadId: t1.thread.id, limit: 200, aroundMessageId: privThread.message.id },
    );
    expect(crossProjectRead.windowedAroundMessageId).toBeNull();
    expect(crossProjectRead.targetMessageMissing).toBe(true);
    expect(crossProjectRead.messages.some((m) => m.id === privThread.message.id)).toBe(false);

    // 8. Private project and cross-org RLS isolation hold even with aroundMessageId set.
    await expect(
      query(memberA.userId, orgA.orgId, 'projects.comms.thread.get', {
        projectId: privateProj,
        threadId: privThread.thread.id,
        aroundMessageId: privThread.message.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(ownerB.userId, orgB.orgId, 'projects.comms.thread.get', {
        projectId: proj1,
        threadId: t1.thread.id,
        aroundMessageId: msg5Id,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
