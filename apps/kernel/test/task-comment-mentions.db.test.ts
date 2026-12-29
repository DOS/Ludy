// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for task comment @mentions, notifications, and comment-linked attachments (#13813):
// - Same-org member @mention persists mentioned_user_ids, returns it in kernel.task.get, and dispatches
//   kernel.task_comment_mention notifications with zero body/title PII copied into detail (self never notified).
// - Cross-org user IDs and private-project non-members are rejected with TASK_COMMENT_INVALID_MENTION (422).
// - Dispatch-time re-verification skips a member removed from a private project before the worker runs.
// - Multipart commentId links ludy_projects.task_attachment.comment_id and rejects cross-org/cross-task/bad UUIDs
//   while rolling back uploaded blobs.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectBoard, ProjectTaskAttachment, ProjectTaskAttachmentListResult } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-for-task-comment-mentions-0123456789';
const ISSUER = 'https://issuer.example.com';
const SYSTEM = { type: 'system' as const, component: 'test' };

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const png = () =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3]);

suite('task comment @mentions, notifications, and comment attachments (#13813)', () => {
  const dbName = `ludy_test_task_cm_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  type Person = { id: string; subject: string; email: string };
  const person = async (tag: string): Promise<Person> => {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@task-cm.test`;
    return {
      id: (await upsertIdentity(db, { issuer: ISSUER, subject, email, name: null })) as string,
      subject,
      email,
    };
  };

  const token = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));

  async function uploadWithComment(
    slug: string,
    who: Person,
    projectId: string,
    projectTaskId: string,
    commentId: string,
    bytes: Uint8Array,
    filename: string,
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename);
    form.append('commentId', commentId);
    const res = await app.request(`/api/projects/${projectId}/tasks/${projectTaskId}/attachments`, {
      method: 'POST',
      body: form,
      headers: {
        authorization: `Bearer ${await token(who)}`,
        'x-ludy-org': slug,
      },
    });
    const body = (await res.json().catch(() => null)) as { attachment?: ProjectTaskAttachment; code?: string } | null;
    return { status: res.status, body };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'task-cm-app-pw', ludy_worker: 'task-cm-worker-pw' });
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appUrl = login('ludy_app', 'task-cm-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'task-cm-worker-pw'), max: 2 });
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime: rt, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('persists mentions, notifies org/private-project members without PII, rejects cross-org/non-members, and links comment attachments', async () => {
    const ownerA = await person('owner-a');
    const memberInProj = await person('member-in');
    const memberOutProj = await person('member-out');
    const ownerB = await person('owner-b');

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA.id), `TaskCm A ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB.id), `TaskCm B ${randomUUID().slice(0, 6)}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')", [
      orgA,
      memberInProj.id,
      memberOutProj.id,
    ]);
    const [slugRowA] = await rows<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgA]);
    const slugA = slugRowA!.slug;

    // Org-wide project
    const { projectId: orgProjId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Org Project', visibility: 'org' },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const { taskId: taskAId } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: orgProjId, title: 'Task A', assigneePositionId: null },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const { taskId: otherTaskId } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: orgProjId, title: 'Task Other', assigneePositionId: null },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const boardA = await rt.query<ProjectBoard>('projects.board', { projectId: orgProjId }, { actor: asUser(ownerA.id), orgId: orgA });
    const ptAId = boardA.tasks.find((t) => t.id === taskAId)!.projectTaskId!;

    // Org B task/comment for cross-org rejection tests
    const { projectId: projBId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Org B Project', visibility: 'org' },
      { actor: asUser(ownerB.id), orgId: orgB, idempotencyKey: randomUUID() },
    );
    const { taskId: taskBId } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: projBId, title: 'Task B', assigneePositionId: null },
      { actor: asUser(ownerB.id), orgId: orgB, idempotencyKey: randomUUID() },
    );
    const { commentId: commentBId } = await rt.execute<{ commentId: string }>(
      'kernel.task.comment',
      { id: taskBId, body: 'B comment' },
      { actor: asUser(ownerB.id), orgId: orgB, idempotencyKey: randomUUID() },
    );

    // Cross-org mention MUST be rejected
    await expect(
      rt.execute(
        'kernel.task.comment',
        { id: taskAId, body: 'Trying cross-org @ownerB', mentionedUserIds: [ownerB.id] },
        { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'TASK_COMMENT_INVALID_MENTION', status: 422 });

    // Valid mention (includes self + memberInProj, deduplicated)
    const secretText = 'Mat khau tuyet mat khong duoc vao notification';
    const { commentId } = await rt.execute<{ commentId: string }>(
      'kernel.task.comment',
      {
        id: taskAId,
        body: `@memberIn ${secretText}`,
        mentionedUserIds: [ownerA.id, memberInProj.id, memberInProj.id],
      },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const { commentId: otherCommentId } = await rt.execute<{ commentId: string }>(
      'kernel.task.comment',
      { id: otherTaskId, body: 'Other task comment' },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // kernel.task.get returns persisted deduplicated mentionedUserIds
    const detail = await rt.query<{ comments: Array<{ id: string; mentionedUserIds?: string[] }> }>(
      'kernel.task.get',
      { id: taskAId },
      { actor: asUser(memberInProj.id), orgId: orgA },
    );
    expect(detail.comments.find((c) => c.id === commentId)?.mentionedUserIds).toEqual([ownerA.id, memberInProj.id]);

    // Dispatch event -> only memberInProj notified (never self ownerA), zero comment body in payload or detail
    const events = await rows<{ id: string; payload: unknown }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.task.comment_mentioned' ORDER BY id DESC LIMIT 1",
      [orgA],
    );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.payload)).not.toContain(secretText);

    await worker.execute('kernel.notification.dispatch', { eventId: events[0]!.id }, { actor: SYSTEM, orgId: orgA });
    const notices = await rows<{ user_id: string; kind: string; subject_type: string; subject_id: string; detail: unknown }>(
      "SELECT user_id, kind, subject_type, subject_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.task_comment_mention' AND subject_id = $2",
      [orgA, taskAId],
    );
    expect(notices).toEqual([
      {
        user_id: memberInProj.id,
        kind: 'kernel.task_comment_mention',
        subject_type: 'kernel.task',
        subject_id: taskAId,
        detail: { commentId },
      },
    ]);

    // Private project checks: non-member rejected; member allowed; revoked before dispatch gets no notification
    const { projectId: privProjId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Private Project', visibility: 'private' },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.add',
      { projectId: privProjId, userId: memberInProj.id },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const { taskId: privTaskId } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: privProjId, title: 'Private Task', assigneePositionId: null },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );

    await expect(
      rt.execute(
        'kernel.task.comment',
        { id: privTaskId, body: 'Leak to outsider', mentionedUserIds: [memberOutProj.id] },
        { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'TASK_COMMENT_INVALID_MENTION', status: 422 });

    const { commentId: privCommentId } = await rt.execute<{ commentId: string }>(
      'kernel.task.comment',
      { id: privTaskId, body: 'Ping @memberIn', mentionedUserIds: [memberInProj.id] },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.remove',
      { projectId: privProjId, userId: memberInProj.id },
      { actor: asUser(ownerA.id), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const privEvents = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.task.comment_mentioned' AND payload ->> 'commentId' = $2",
      [orgA, privCommentId],
    );
    expect(privEvents).toHaveLength(1);
    const sentAfterRevoke = await worker.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: privEvents[0]!.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(sentAfterRevoke.sent).toBe(0);

    // HTTP comment attachment link: author succeeds and persists commentId
    const okUpload = await uploadWithComment(slugA, ownerA, orgProjId, ptAId, commentId, png(), 'shot.png');
    expect(okUpload.status).toBe(201);
    expect(okUpload.body?.attachment?.commentId).toBe(commentId);

    const listed = await rt.query<ProjectTaskAttachmentListResult>(
      'projects.task.attachment.list',
      { projectId: orgProjId, taskId: taskAId },
      { actor: asUser(memberInProj.id), orgId: orgA },
    );
    expect(listed.attachments.find((a) => a.id === okUpload.body?.attachment?.id)?.commentId).toBe(commentId);

    // Another non-admin member MUST NOT attach to someone else's comment (403 + blob rollback)
    const blobsBefore = store.blobs.size;
    const otherMemberAtt = await uploadWithComment(slugA, memberInProj, orgProjId, ptAId, commentId, png(), 'spoof.png');
    expect(otherMemberAtt.status).toBe(403);
    expect(otherMemberAtt.body?.code).toBe('FORBIDDEN');

    // Cross-org, cross-task, and invalid UUID commentId MUST fail and roll back blobs
    const crossOrg = await uploadWithComment(slugA, ownerA, orgProjId, ptAId, commentBId, png(), 'cross-org.png');
    expect(crossOrg.status).toBe(404);
    expect(crossOrg.body?.code).toBe('TASK_COMMENT_NOT_FOUND');

    const crossTask = await uploadWithComment(slugA, ownerA, orgProjId, ptAId, otherCommentId, png(), 'cross-task.png');
    expect(crossTask.status).toBe(404);
    expect(crossTask.body?.code).toBe('TASK_COMMENT_NOT_FOUND');

    const badUuid = await uploadWithComment(slugA, ownerA, orgProjId, ptAId, 'not-a-uuid', png(), 'bad.png');
    expect(badUuid.status).toBe(400);
    expect(badUuid.body?.code).toBe('INVALID');

    expect(store.blobs.size).toBe(blobsBefore);

    // Verify task_attachment_comment_fk uses ON DELETE SET NULL (comment_id) so org_purge can delete task_comment first.
    const [fkRow] = await rows<{ confdeltype: string; def: string }>(
      `SELECT confdeltype, pg_catalog.pg_get_constraintdef(oid) AS def
         FROM pg_catalog.pg_constraint
        WHERE conname = 'task_attachment_comment_fk'
          AND conrelid = 'ludy_projects.task_attachment'::regclass`,
    );
    expect(fkRow?.confdeltype).toBe('n');
    expect(fkRow?.def).toContain('ON DELETE SET NULL (comment_id)');
  });
});
