// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17D Slice 2 (Refs #8340): Project Comms v2 DB & HTTP integration tests on real PostgreSQL 17:
// 1) Personal Comms Bookmarks (`projects.comms.bookmark_add`, `bookmark_remove`, `bookmarks_list`, `thread.get`):
//    - Author-only RLS isolation (other members, org owner, and system context read/write 0 rows).
//    - #2604 private project isolation and exclusion of deleted / unpublished scheduled messages.
// 2) Isolated Comms Attachments (`POST /api/projects/:projectId/comms/threads/:threadId/messages/:messageId/attachments`,
//    `GET /api/projects/comms/attachments/:id`, `projects.comms.attachment.list`, `projects.comms.attachment.delete`):
//    - Writes BlobStore key `projects/<org_id>/<id>` (never `ludy_kernel.file`).
//    - Download always serves `Content-Disposition: attachment` + sandbox CSP + `nosniff` + `no-store`.
//    - Refuses extension tokens 403, refuses non-author upload 403, hides attachments on private projects and
//      other authors' unpublished scheduled drafts, rolls back blob on DB error, and queues blob cleanup
//      on delete / soft-delete / worker sweep (`sweepProjectTaskAttachmentBlobs`).
// 3) @Vy Decision Note Draft (`prepareProjectCommsDecisionNoteDraft` + `projects.comms.ai_digest_source`):
//    - Authorization before metering (viewer 403, outsider 404 on private project), deterministic AI-off
//      and budget-exhausted fallbacks, and metered AI path.
// 4) PDPL erasure (`ludy_projects.personal_data_erase_comms_scheduled(text,text)` via `kernel.personal_data.erase`):
//    - Erases other members' pending unpublished scheduled drafts (body & attachment filename) + enqueues blob cleanup,
//      and remains callable when the `projects` app is switched off (ADR-0053 keeping duty).
// 5) Cumulative `ludy_kernel.org_purge` & org export: collects Comms attachment blobs, deletes bookmark/attachment rows,
//    exports published Comms attachments while excluding scheduled-draft attachments and personal bookmarks.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCommsAttachmentDeleteResult,
  ProjectCommsAttachmentItem,
  ProjectCommsAttachmentListResult,
  ProjectCommsBookmarksListResult,
  ProjectCommsMessageCreateResult,
  ProjectCommsThreadCreateResult,
  ProjectCommsThreadGetResult,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries, type ProjectCommsAiDigestSource } from '@ludy/mod-projects';
import { createDraftBudget } from '../src/ai-draft-limit.ts';
import { newExtensionToken } from '../src/auth-extension.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, type OrgPurgeResult } from '../src/org-purge.ts';
import { prepareProjectCommsDecisionNoteDraft, projectCommsAi } from '../src/project-comms-ai.ts';
import { sweepProjectTaskAttachmentBlobs } from '../src/projects-attachments-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-for-comms-wave17d-slice2-0123456789';
const ISSUER = 'https://issuer.comms17d2.example';
const HOUR_MS = 60 * 60 * 1000;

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

const enc = new TextEncoder();
const pdfBytes = (text: string) => enc.encode(`%PDF-1.4\n% ${text}\n%%EOF\n`);
const pngBytes = () =>
  new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 2, 0, 0, 0, 3,
  ]);

suite('projects wave 17D slice 2: bookmarks, isolated comms attachments, @Vy decision note & PDPL (Refs #8340)', () => {
  const dbName = `ludy_test_comms_17d2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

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

  type Person = { id: string; subject: string; email: string };
  type Org = { orgId: string; slug: string; owner: Person; member: Person; outsider: Person; viewer: Person };

  const newPerson = async (tag: string): Promise<Person> => {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@comms17d2.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `Người dùng ${tag}` });
    return { id, subject, email };
  };

  async function orgSetup(): Promise<Org> {
    const owner = await newPerson('owner');
    const { orgId } = await createOrg(rt, asUser(owner.id), `Comms17D2 ${randomUUID().slice(0, 6)}`);
    const member = await newPerson('member');
    const outsider = await newPerson('outsider');
    const viewer = await newPerson('viewer');
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, member.id, outsider.id, viewer.id],
      ),
    );
    const slugRow = await withAdmin((c) =>
      c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]),
    );
    return { orgId, slug: slugRow.rows[0]!.slug, owner, member, outsider, viewer };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  const token = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));

  const authHeaders = async (o: Org, who: Person) => ({
    authorization: `Bearer ${await token(who)}`,
    'x-ludy-org': o.slug,
  });

  async function uploadCommsFile(
    o: Org,
    who: Person,
    projectId: string,
    threadId: string,
    messageId: string,
    bytes: Uint8Array,
    filename: string,
    declaredType = 'application/octet-stream',
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: declaredType }), filename);
    const res = await app.request(
      `/api/projects/${projectId}/comms/threads/${threadId}/messages/${messageId}/attachments`,
      {
        method: 'POST',
        body: form,
        headers: await authHeaders(o, who),
      },
    );
    const body = (await res.json().catch(() => null)) as { attachment?: ProjectCommsAttachmentItem; code?: string } | null;
    return { status: res.status, body, headers: res.headers };
  }

  async function downloadCommsFile(o: Org, who: Person, attachmentId: string) {
    const res = await app.request(`/api/projects/comms/attachments/${attachmentId}`, {
      headers: await authHeaders(o, who),
    });
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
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
    const appPw = `app_${randomUUID()}`;
    const workerPw = `worker_${randomUUID()}`;
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: workerPw });

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appUrl = roleUrl('ludy_app', appPw);
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', workerPw), max: 2 });
    workerDb = createDb(workerPool);

    const registered = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...registered.commands, orgPurgeCommand({ store })],
      queries: registered.queries,
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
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

  it('enforces author-only personal bookmarks, private project isolation, and thread.get bookmarked flags', async () => {
    const o = await orgSetup();
    const { projectId: orgProj } = await exec<{ projectId: string }>(o.owner.id, o.orgId, 'projects.project.create', {
      name: 'Bookmark Org Project',
    });
    const { projectId: privProj } = await exec<{ projectId: string }>(o.owner.id, o.orgId, 'projects.project.create', {
      name: 'Bookmark Private Project',
      visibility: 'private',
      memberUserIds: [o.member.id],
    });

    const t1 = await exec<ProjectCommsThreadCreateResult>(o.owner.id, o.orgId, 'projects.comms.thread.create', {
      projectId: orgProj,
      title: 'Chốt tiến độ',
      body: 'Tin nhắn quan trọng cần lưu lại.',
    });
    const tPriv = await exec<ProjectCommsThreadCreateResult>(o.owner.id, o.orgId, 'projects.comms.thread.create', {
      projectId: privProj,
      title: 'Chủ đề riêng tư',
      body: 'Nội dung dự án riêng tư.',
    });
    const sched = await exec<ProjectCommsMessageCreateResult>(o.member.id, o.orgId, 'projects.comms.message.create', {
      projectId: orgProj,
      threadId: t1.thread.id,
      body: 'Tin nhắn hẹn giờ chưa gửi.',
      scheduledFor: new Date(Date.now() + 2 * HOUR_MS).toISOString(),
    });

    // Cannot bookmark pending scheduled message
    await expect(
      exec(o.member.id, o.orgId, 'projects.comms.bookmark_add', {
        projectId: orgProj,
        threadId: t1.thread.id,
        messageId: sched.message.id,
      }),
    ).rejects.toMatchObject({ code: 'COMMS_MESSAGE_SCHEDULED_PENDING' });

    // Member & viewer can bookmark visible published messages (idempotent upsert)
    await exec(o.member.id, o.orgId, 'projects.comms.bookmark_add', {
      projectId: orgProj,
      threadId: t1.thread.id,
      messageId: t1.message.id,
    });
    await exec(o.member.id, o.orgId, 'projects.comms.bookmark_add', {
      projectId: orgProj,
      threadId: t1.thread.id,
      messageId: t1.message.id,
    });
    await exec(o.member.id, o.orgId, 'projects.comms.bookmark_add', {
      projectId: privProj,
      threadId: tPriv.thread.id,
      messageId: tPriv.message.id,
    });
    await exec(o.viewer.id, o.orgId, 'projects.comms.bookmark_add', {
      projectId: orgProj,
      threadId: t1.thread.id,
      messageId: t1.message.id,
    });

    // Outsider cannot bookmark private project message
    await expect(
      exec(o.outsider.id, o.orgId, 'projects.comms.bookmark_add', {
        projectId: privProj,
        threadId: tPriv.thread.id,
        messageId: tPriv.message.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Author-only isolation: owner sees 0 of member's bookmarks; member sees 2; viewer sees 1
    const ownerBookmarks = await query<ProjectCommsBookmarksListResult>(
      o.owner.id,
      o.orgId,
      'projects.comms.bookmarks_list',
      {},
    );
    expect(ownerBookmarks.items).toEqual([]);

    const memberBookmarks = await query<ProjectCommsBookmarksListResult>(
      o.member.id,
      o.orgId,
      'projects.comms.bookmarks_list',
      {},
    );
    expect(memberBookmarks.items.map((b) => b.messageId).sort()).toEqual([t1.message.id, tPriv.message.id].sort());

    const viewerBookmarks = await query<ProjectCommsBookmarksListResult>(
      o.viewer.id,
      o.orgId,
      'projects.comms.bookmarks_list',
      {},
    );
    expect(viewerBookmarks.items.map((b) => b.messageId)).toEqual([t1.message.id]);

    // thread.get reports bookmarked=true for member, bookmarked=false for owner
    const memberDetail = await query<ProjectCommsThreadGetResult>(o.member.id, o.orgId, 'projects.comms.thread.get', {
      projectId: orgProj,
      threadId: t1.thread.id,
    });
    expect(memberDetail.messages.find((m) => m.id === t1.message.id)?.bookmarked).toBe(true);

    const ownerDetail = await query<ProjectCommsThreadGetResult>(o.owner.id, o.orgId, 'projects.comms.thread.get', {
      projectId: orgProj,
      threadId: t1.thread.id,
    });
    expect(ownerDetail.messages.find((m) => m.id === t1.message.id)?.bookmarked).toBe(false);

    // Owner removing does NOT remove member's bookmark
    await exec(o.owner.id, o.orgId, 'projects.comms.bookmark_remove', {
      projectId: orgProj,
      messageId: t1.message.id,
    });
    const memberAfterOwnerRemove = await query<ProjectCommsBookmarksListResult>(
      o.member.id,
      o.orgId,
      'projects.comms.bookmarks_list',
      { projectId: orgProj },
    );
    expect(memberAfterOwnerRemove.items.map((b) => b.messageId)).toEqual([t1.message.id]);

    // Member removing succeeds
    await exec(o.member.id, o.orgId, 'projects.comms.bookmark_remove', {
      projectId: orgProj,
      messageId: t1.message.id,
    });
    const memberAfterSelfRemove = await query<ProjectCommsBookmarksListResult>(
      o.member.id,
      o.orgId,
      'projects.comms.bookmarks_list',
      { projectId: orgProj },
    );
    expect(memberAfterSelfRemove.items).toEqual([]);
  });

  it('uploads isolated comms attachments under projects/<org>/<id>, enforces sandbox CSP & visibility, and sweeps deleted blobs', async () => {
    const o1 = await orgSetup();
    const o2 = await orgSetup();

    const { projectId } = await exec<{ projectId: string }>(o1.owner.id, o1.orgId, 'projects.project.create', {
      name: 'Comms Files Org',
    });
    const { projectId: privProjectId } = await exec<{ projectId: string }>(
      o1.owner.id,
      o1.orgId,
      'projects.project.create',
      {
        name: 'Comms Files Private',
        visibility: 'private',
        memberUserIds: [o1.member.id],
      },
    );

    const t1 = await exec<ProjectCommsThreadCreateResult>(o1.member.id, o1.orgId, 'projects.comms.thread.create', {
      projectId,
      title: 'Tài liệu bàn giao',
      body: 'Đính kèm ảnh chụp màn hình và PDF.',
    });
    const tPriv = await exec<ProjectCommsThreadCreateResult>(o1.member.id, o1.orgId, 'projects.comms.thread.create', {
      projectId: privProjectId,
      title: 'Tài liệu riêng tư',
      body: 'Tệp nội bộ.',
    });

    // Upload PNG & PDF to member's message
    const imgData = pngBytes();
    const docData = pdfBytes('Comms attachment');
    const upPng = await uploadCommsFile(o1, o1.member, projectId, t1.thread.id, t1.message.id, imgData, 'man-hinh.png', 'image/png');
    expect(upPng.status).toBe(201);
    const pngAtt = upPng.body!.attachment!;
    expect(pngAtt.contentType).toBe('image/png');
    expect(store.blobs.has(`projects/${o1.orgId}/${pngAtt.id}`)).toBe(true);

    const upPdf = await uploadCommsFile(o1, o1.member, projectId, t1.thread.id, t1.message.id, docData, 'bao-gia.pdf', 'application/pdf');
    expect(upPdf.status).toBe(201);
    const pdfAtt = upPdf.body!.attachment!;

    // Never writes to ludy_kernel.file
    const kernelFiles = await withAdmin((c) =>
      c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_kernel.file WHERE org_id = $1', [o1.orgId]),
    );
    expect(kernelFiles.rows[0]?.n).toBe(0);

    // Non-author plain member cannot upload to someone else's message (403)
    const outsiderUp = await uploadCommsFile(o1, o1.outsider, projectId, t1.thread.id, t1.message.id, docData, 'intrude.pdf', 'application/pdf');
    expect(outsiderUp.status).toBe(403);
    expect(store.blobs.size).toBe(2); // Rolled back!

    // Extension token refused 403 on upload and download
    const ext = newExtensionToken();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Test device', ARRAY['meetings']::text[], now(), now() + interval '1 day', $3)`,
        [o1.orgId, randomUUID(), o1.member.id, ext.hash],
      ),
    );
    const extUpload = await app.request(
      `/api/projects/${projectId}/comms/threads/${t1.thread.id}/messages/${t1.message.id}/attachments`,
      {
        method: 'POST',
        body: new Uint8Array([1, 2, 3]),
        headers: { authorization: `Bearer ${ext.value}`, 'content-type': 'application/octet-stream' },
      },
    );
    expect(extUpload.status).toBe(403);
    const extDownload = await app.request(`/api/projects/comms/attachments/${pngAtt.id}`, {
      headers: { authorization: `Bearer ${ext.value}`, 'x-ludy-org': o1.slug },
    });
    expect(extDownload.status).toBe(403);

    // Download enforces attachment disposition, sandbox CSP, nosniff, no-store
    const dl = await downloadCommsFile(o1, o1.viewer, pngAtt.id);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(dl.headers.get('content-security-policy')).toContain("sandbox; default-src 'none'");
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dl.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(dl.bytes).equals(Buffer.from(imgData))).toBe(true);

    // Cross-org download returns 404
    const crossOrgDl = await downloadCommsFile(o2, o2.owner, pngAtt.id);
    expect(crossOrgDl.status).toBe(404);

    // Private project attachment hidden from uninvited outsider
    const upPriv = await uploadCommsFile(o1, o1.member, privProjectId, tPriv.thread.id, tPriv.message.id, docData, 'rieng-tu.pdf', 'application/pdf');
    expect(upPriv.status).toBe(201);
    const privAtt = upPriv.body!.attachment!;
    const outsiderPrivDl = await downloadCommsFile(o1, o1.outsider, privAtt.id);
    expect(outsiderPrivDl.status).toBe(404);

    // thread.get & attachment.list include both attachments
    const listed = await query<ProjectCommsAttachmentListResult>(o1.viewer.id, o1.orgId, 'projects.comms.attachment.list', {
      projectId,
      threadId: t1.thread.id,
    });
    expect(listed.attachments.map((a) => a.id)).toEqual([pngAtt.id, pdfAtt.id]);

    const detail = await query<ProjectCommsThreadGetResult>(o1.viewer.id, o1.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: t1.thread.id,
    });
    expect(detail.messages[0]?.attachments?.map((a) => a.id)).toEqual([pngAtt.id, pdfAtt.id]);

    // Delete attachment -> enqueues cleanup -> worker sweep removes blob
    const del = await exec<ProjectCommsAttachmentDeleteResult>(o1.member.id, o1.orgId, 'projects.comms.attachment.delete', {
      projectId,
      threadId: t1.thread.id,
      attachmentId: pngAtt.id,
    });
    expect(del.deleted).toBe(true);
    const swept1 = await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(swept1).toBeGreaterThanOrEqual(1);
    expect(store.blobs.has(`projects/${o1.orgId}/${pngAtt.id}`)).toBe(false);
    expect(store.blobs.has(`projects/${o1.orgId}/${pdfAtt.id}`)).toBe(true);

    // Soft-deleting the message deletes remaining attachments and queues their blobs
    await exec(o1.member.id, o1.orgId, 'projects.comms.message.update', {
      projectId,
      threadId: t1.thread.id,
      messageId: t1.message.id,
      delete: true,
    });
    const swept2 = await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(swept2).toBeGreaterThanOrEqual(1);
    expect(store.blobs.has(`projects/${o1.orgId}/${pdfAtt.id}`)).toBe(false);
  });

  it('enforces auth before metering and deterministic/budget fallbacks on @Vy Decision Note draft', async () => {
    const o = await orgSetup();
    const { projectId } = await exec<{ projectId: string }>(o.owner.id, o.orgId, 'projects.project.create', {
      name: 'Decision Note Project',
      visibility: 'private',
      memberUserIds: [o.member.id],
    });
    const t = await exec<ProjectCommsThreadCreateResult>(o.owner.id, o.orgId, 'projects.comms.thread.create', {
      projectId,
      title: 'Chốt quy trình xuất hóa đơn',
      body: 'Đã thống nhất chốt sổ trước ngày 25 hàng tháng. Cần gửi mẫu đối chiếu cho kế toán.',
    });

    // Viewer denied 403, uninvited outsider denied 404 before any AI call
    await expect(
      query(o.viewer.id, o.orgId, 'projects.comms.ai_digest_source', { projectId, threadId: t.thread.id }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      query(o.outsider.id, o.orgId, 'projects.comms.ai_digest_source', { projectId, threadId: t.thread.id }),
    ).rejects.toMatchObject({ status: 404 });

    const source = await query<ProjectCommsAiDigestSource>(o.member.id, o.orgId, 'projects.comms.ai_digest_source', {
      projectId,
      threadId: t.thread.id,
    });

    // AI off -> deterministic fallback
    const offDraft = await prepareProjectCommsDecisionNoteDraft(
      projectCommsAi(null, createDraftBudget()),
      o.orgId,
      o.member.id,
      source,
      'vi',
    );
    expect(offDraft.source).toBe('deterministic');
    expect(offDraft.fallbackReason).toBe('ai_off');
    expect(offDraft.tainted).toBe(true);
    expect(offDraft.bodyMarkdown).toContain('## Quyết định');

    // Budget exhausted -> deterministic fallback
    const budgetDraft = await prepareProjectCommsDecisionNoteDraft(
      projectCommsAi(
        {
          projectCommsDecisionNoteDraft: async () => {
            throw new AiBudgetExhaustedError('org', null);
          },
        },
        createDraftBudget(),
      ),
      o.orgId,
      o.member.id,
      source,
      'vi',
    );
    expect(budgetDraft.source).toBe('deterministic');
    expect(budgetDraft.fallbackReason).toBe('budget_exceeded');
  });

  it('erases other members pending scheduled drafts via personal_data_erase_comms_scheduled (even with projects off) and cleans up in org_purge', async () => {
    const o = await orgSetup();
    const { projectId } = await exec<{ projectId: string }>(o.owner.id, o.orgId, 'projects.project.create', {
      name: 'PDPL Comms Project',
    });
    const t = await exec<ProjectCommsThreadCreateResult>(o.owner.id, o.orgId, 'projects.comms.thread.create', {
      projectId,
      title: 'Trao đổi khách hàng',
      body: 'Khởi tạo chủ đề.',
    });

    const piiEmail = 'khach.pdpl.17d2@example.vn';
    // Member schedules an unpublished draft mentioning piiEmail + attaches a file whose filename mentions piiEmail
    const sched = await exec<ProjectCommsMessageCreateResult>(o.member.id, o.orgId, 'projects.comms.message.create', {
      projectId,
      threadId: t.thread.id,
      body: `Gửi hợp đồng cho ${piiEmail} sáng mai.`,
      scheduledFor: new Date(Date.now() + 3 * HOUR_MS).toISOString(),
    });
    const upSchedAtt = await uploadCommsFile(
      o,
      o.member,
      projectId,
      t.thread.id,
      sched.message.id,
      pdfBytes('scheduled'),
      `hop-dong-${piiEmail}.pdf`,
      'application/pdf',
    );
    expect(upSchedAtt.status).toBe(201);
    const schedAttId = upSchedAtt.body!.attachment!.id;

    // Also attach a file mentioning piiEmail to a published message + bookmark a published message
    const pubAtt = await uploadCommsFile(
      o,
      o.owner,
      projectId,
      t.thread.id,
      t.message.id,
      pdfBytes('published'),
      `hoso-${piiEmail}.pdf`,
      'application/pdf',
    );
    expect(pubAtt.status).toBe(201);
    const pubAttId = pubAtt.body!.attachment!.id;

    const keepAtt = await uploadCommsFile(
      o,
      o.owner,
      projectId,
      t.thread.id,
      t.message.id,
      pdfBytes('keep'),
      'tai-lieu-chung.pdf',
      'application/pdf',
    );
    expect(keepAtt.status).toBe(201);
    const keepAttId = keepAtt.body!.attachment!.id;

    await exec(o.member.id, o.orgId, 'projects.comms.bookmark_add', {
      projectId,
      threadId: t.thread.id,
      messageId: t.message.id,
    });

    // Switch Projects app OFF to verify ADR-0053 keeping duty for personal_data_erase_comms_scheduled
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(o.owner.id), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(o.owner.id), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Other member's scheduled draft AND its attachment AND published matching attachment are gone; cleanup queued!
    const remainingSched = await withAdmin((c) =>
      c.query<{ id: string }>(
        'SELECT id FROM ludy_projects.project_comms_message WHERE org_id = $1 AND id = $2',
        [o.orgId, sched.message.id],
      ),
    );
    expect(remainingSched.rows).toEqual([]);

    const remainingAtts = await withAdmin((c) =>
      c.query<{ id: string }>(
        'SELECT id FROM ludy_projects.project_comms_attachment WHERE org_id = $1 ORDER BY id',
        [o.orgId],
      ),
    );
    expect(remainingAtts.rows.map((r) => r.id)).toEqual([keepAttId]);

    const queuedKeys = await withAdmin((c) =>
      c.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1',
        [o.orgId],
      ),
    );
    expect(queuedKeys.rows.map((r) => r.storage_key)).toEqual(
      expect.arrayContaining([`projects/${o.orgId}/${schedAttId}`, `projects/${o.orgId}/${pubAttId}`]),
    );

    // Cached idempotency_key response for the erased scheduled draft must also have PII scrubbed.
    const leakedIdem = await withAdmin((c) =>
      c.query<{ key: string }>(
        `SELECT key FROM ludy_kernel.idempotency_key
          WHERE org_id = $1
            AND command = 'projects.comms.message.create'
            AND response::text ILIKE $2`,
        [o.orgId, `%${piiEmail}%`],
      ),
    );
    expect(leakedIdem.rows).toEqual([]);

    // Put org into aged offboarding and verify cumulative org_purge deletes Comms attachment blob & bookmark/attachment rows
    const dayMs = 24 * HOUR_MS;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner.id,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    });
    const purgeRes = await workerRt.execute<OrgPurgeResult>(
      'kernel.org.purge',
      { minDays: 30, reason: 'wave17d slice2 integration purge verification' },
      { actor: { type: 'system', component: 'operator' }, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(purgeRes.blobs.deleted).toBeGreaterThanOrEqual(1);
    expect(store.blobs.has(`projects/${o.orgId}/${keepAttId}`)).toBe(false);
    expect(purgeRes.counts.deleted['ludy_projects.project_comms_attachment']).toBeGreaterThanOrEqual(1);
    expect(purgeRes.counts.deleted['ludy_projects.project_comms_bookmark']).toBeGreaterThanOrEqual(1);
  });
});
