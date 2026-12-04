// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration test for isolated project task attachments HTTP edge, BlobStore isolation, and worker sweep (#6340, ADR-0064):
//   - POST /api/projects/:projectId/tasks/:projectTaskId/attachments writes BlobStore key projects/<org>/<attachment> (never ludy_kernel.file)
//   - GET /api/projects/attachments/:id ALWAYS sends Content-Disposition: attachment + strict sandbox CSP + nosniff + no-store
//   - >25 MiB rejected 413, failed DB/command rolls back BlobStore object, extension token & bad Origin refused 403
//   - Worker sweep (sweepProjectTaskAttachmentBlobs) deletes doomed blobs after manual delete / cascade without touching other orgs
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { PROJECT_TASK_ATTACHMENT_MAX_BYTES, type ProjectBoard, type ProjectTaskAttachment } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { hashExtensionSecret, newExtensionToken } from '../src/auth-extension.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { sweepProjectTaskAttachmentBlobs } from '../src/projects-attachments-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-for-project-attachments-0123456789';
const ISSUER = 'https://issuer.example.com';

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
const pdf = (text: string) => enc.encode(`%PDF-1.4\n% ${text}\n%%EOF\n`);
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3]);
const html = () => enc.encode('<!doctype html><html><body><script>alert(1)</script></body></html>');

suite('project task attachments HTTP edge, BlobStore isolation, and cleanup sweep (#6340)', () => {
  const dbName = `ludy_test_proj_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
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
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  type Person = { id: string; subject: string; email: string };
  type Org = { orgId: string; slug: string; owner: Person; member: Person; viewer: Person };
  const person = async (tag: string): Promise<Person> => {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-att.test`;
    return { id: (await upsertIdentity(db, { issuer: ISSUER, subject, email, name: null })) as string, subject, email };
  };
  async function orgSetup(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner.id), `Proj Att ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
      orgId,
      member.id,
      viewer.id,
    ]);
    const [slugRow] = await rows<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
    return { orgId, slug: slugRow!.slug, owner, member, viewer };
  }

  const token = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  const authHeaders = async (o: Org, who: Person) => ({ authorization: `Bearer ${await token(who)}`, 'x-ludy-org': o.slug });

  async function upload(
    o: Org,
    who: Person,
    projectId: string,
    projectTaskId: string,
    bytes: Uint8Array,
    filename: string,
    declaredType = 'application/octet-stream',
    extraHeaders: Record<string, string> = {},
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: declaredType }), filename);
    const res = await app.request(`/api/projects/${projectId}/tasks/${projectTaskId}/attachments`, {
      method: 'POST',
      body: form,
      headers: { ...(await authHeaders(o, who)), ...extraHeaders },
    });
    const body = (await res.json().catch(() => null)) as { attachment?: ProjectTaskAttachment; code?: string } | null;
    return { status: res.status, body, headers: res.headers };
  }

  async function download(o: Org, who: Person, attachmentId: string) {
    const res = await app.request(`/api/projects/attachments/${attachmentId}`, { headers: await authHeaders(o, who) });
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string, max: 1 });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'proj-att-app-pw', ludy_worker: 'proj-att-worker-pw' });
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appUrl = login('ludy_app', 'proj-att-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'proj-att-worker-pw'), max: 2 });
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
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

  it('uploads under projects/<org>/<id>, enforces attachment disposition & sandbox CSP, rolls back failures, and sweeps deleted blobs', async () => {
    const o1 = await orgSetup();
    const o2 = await orgSetup();

    const { projectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Files Project' },
      { actor: asUser(o1.owner.id), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    const { taskId } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Attach Target', assigneePositionId: null },
      { actor: asUser(o1.member.id), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    const board = await rt.query<ProjectBoard>('projects.board', { projectId }, { actor: asUser(o1.owner.id), orgId: o1.orgId });
    const projectTaskId = board.tasks.find((t) => t.id === taskId)!.projectTaskId!;

    const { projectId: p2Id } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Org 2 Project' },
      { actor: asUser(o2.owner.id), orgId: o2.orgId, idempotencyKey: randomUUID() },
    );
    const { taskId: t2Id } = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: p2Id, title: 'Org 2 Task', assigneePositionId: null },
      { actor: asUser(o2.owner.id), orgId: o2.orgId, idempotencyKey: randomUUID() },
    );
    const b2 = await rt.query<ProjectBoard>('projects.board', { projectId: p2Id }, { actor: asUser(o2.owner.id), orgId: o2.orgId });
    const pt2Id = b2.tasks.find((t) => t.id === t2Id)!.projectTaskId!;

    // Upload PNG, PDF, HTML across o1 and o2: never touches ludy_kernel.file
    const upPng = await upload(o1, o1.member, projectId, projectTaskId, png(), 'shot.png', 'image/png');
    expect(upPng.status).toBe(201);
    const attPng = upPng.body!.attachment!;

    const upPdf = await upload(o1, o1.member, projectId, projectTaskId, pdf('spec'), 'tài liệu.pdf', 'application/octet-stream');
    expect(upPdf.status).toBe(201);
    expect(upPdf.body!.attachment!.contentType).toBe('application/pdf');

    const upHtml = await upload(o1, o1.member, projectId, projectTaskId, html(), 'evil.png', 'image/png');
    expect(upHtml.status).toBe(201);
    expect(upHtml.body!.attachment!.contentType).toBe('text/html');

    const upO2 = await upload(o2, o2.owner, p2Id, pt2Id, png(), 'o2.png', 'image/png');
    expect(upO2.status).toBe(201);
    const attO2 = upO2.body!.attachment!;

    const [fileCount] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.file WHERE org_id = $1', [o1.orgId]);
    expect(Number(fileCount?.n ?? 0)).toBe(0);
    expect(store.blobs.has(`projects/${o1.orgId}/${attPng.id}`)).toBe(true);
    expect(store.blobs.has(`projects/${o2.orgId}/${attO2.id}`)).toBe(true);

    // Download ALWAYS uses Content-Disposition: attachment + sandbox CSP (even for PNG/PDF)
    const dlPng = await download(o1, o1.viewer, attPng.id);
    expect(dlPng.status).toBe(200);
    expect(dlPng.headers.get('content-disposition')).toMatch(/^attachment;\s*filename=/);
    expect(dlPng.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'; style-src 'none'; script-src 'none'");
    expect(dlPng.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlPng.headers.get('cache-control')).toBe('private, no-store');
    expect(dlPng.bytes).toEqual(png());

    const dlHtml = await download(o1, o1.member, upHtml.body!.attachment!.id);
    expect(dlHtml.headers.get('content-disposition')).toMatch(/^attachment;/);

    // Cross-org denied with 404
    const crossDl = await download(o2, o2.owner, attPng.id);
    expect(crossDl.status).toBe(404);

    // Bad Origin refused 403 and no blob leaked
    const blobsBeforeBad = store.blobs.size;
    const badOrigin = await upload(o1, o1.member, projectId, projectTaskId, png(), 'x.png', 'image/png', { origin: 'https://evil.example' });
    expect(badOrigin.status).toBe(403);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // Viewer & missing task upload roll back cleanly with zero leaked blobs
    const viewerUp = await upload(o1, o1.viewer, projectId, projectTaskId, png(), 'viewer.png');
    expect(viewerUp.status).toBe(403);
    const missingTaskUp = await upload(o1, o1.member, projectId, randomUUID(), png(), 'missing.png');
    expect(missingTaskUp.status).toBe(404);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // >25 MiB rejected 413 cleanly
    const oversized = await app.request(`/api/projects/${projectId}/tasks/${projectTaskId}/attachments?filename=big.bin`, {
      method: 'POST',
      body: new Uint8Array(PROJECT_TASK_ATTACHMENT_MAX_BYTES + 1),
      headers: { ...(await authHeaders(o1, o1.member)), 'content-type': 'application/octet-stream' },
    });
    expect(oversized.status).toBe(413);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // Extension token refused 403 on both upload and download
    const ext = newExtensionToken();
    await rows(
      `INSERT INTO ludy_kernel.extension_token (id, org_id, user_id, label, scopes, token_sha256, expires_at)
       VALUES ($1, $2, $3, 'ext', ARRAY['notes.write']::text[], $4, now() + interval '1 day')`,
      [randomUUID(), o1.orgId, o1.member.id, hashExtensionSecret(ext.secret)],
    );
    const extPost = await app.request(`/api/projects/${projectId}/tasks/${projectTaskId}/attachments`, {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
      headers: { authorization: `Bearer ${ext.bearer}`, 'content-type': 'application/octet-stream' },
    });
    expect(extPost.status).toBe(403);
    const extGet = await app.request(`/api/projects/attachments/${attPng.id}`, {
      headers: { authorization: `Bearer ${ext.bearer}` },
    });
    expect(extGet.status).toBe(403);

    // Delete triggers cleanup queue and worker sweep removes blob without touching org 2
    await rt.execute(
      'projects.task.attachment.delete',
      { projectId, attachmentId: attPng.id },
      { actor: asUser(o1.member.id), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    const [doomedCountBefore] = await rows<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1 AND storage_key = $2',
      [o1.orgId, `projects/${o1.orgId}/${attPng.id}`],
    );
    expect(Number(doomedCountBefore?.n ?? 0)).toBe(1);

    const swept = await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(swept).toBe(1);
    expect(store.blobs.has(`projects/${o1.orgId}/${attPng.id}`)).toBe(false);
    expect(store.blobs.has(`projects/${o2.orgId}/${attO2.id}`)).toBe(true);

    // Removing the task from project cascades task_attachment -> cleanup trigger -> worker sweep
    await rt.execute(
      'projects.task.remove',
      { projectId, taskId },
      { actor: asUser(o1.owner.id), orgId: o1.orgId, idempotencyKey: randomUUID() },
    );
    const sweptCascade = await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(sweptCascade).toBe(2);
    expect(store.blobs.has(`projects/${o1.orgId}/${upPdf.body!.attachment!.id}`)).toBe(false);
    expect(store.blobs.has(`projects/${o1.orgId}/${upHtml.body!.attachment!.id}`)).toBe(false);
    expect(store.blobs.has(`projects/${o2.orgId}/${attO2.id}`)).toBe(true);
    const [doomedCountAfter] = await rows<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1',
      [o1.orgId],
    );
    expect(Number(doomedCountAfter?.n ?? 0)).toBe(0);
  });
});
