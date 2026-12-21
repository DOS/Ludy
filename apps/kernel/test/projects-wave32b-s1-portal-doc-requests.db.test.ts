// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for Wave 32B Slice 1 (#10250):
// Client Portal Document Requests & Safe Tainted Upload Engine.
// Verifies manager CRUD + RBAC, portal_link_open_v2 projection (v1 parity),
// POST /api/projects/portal/document-request/upload (header/form token, magic-byte MIME allowlist,
// SVG/HTML/XML/binary rejection with zero orphan blobs, 10 MiB cap, conflict locks, reupload blob cleanup),
// optional OTP gating + HMAC uploader_email_hash, rate limiting + CORS preflight,
// SQL tainted=true CHECK, private project RLS, authenticated download security headers,
// PDPL erasure, and ludy_kernel.org_purge blob key collection.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, DEFAULT_MESSAGE_ID_DOMAIN, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
  type ProjectPortalDocRequestListResult,
  type ProjectPortalDocRequestMutateResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { contentGeneration, DomainError, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { newExtensionToken } from '../src/auth-extension.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { sweepProjectTaskAttachmentBlobs } from '../src/projects-attachments-worker.ts';
import { derivePortalSessionKey, portalView, portalViewLegacyV1 } from '../src/projects-portal.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave32b-s1-doc-requests-0123456789';
const ISSUER = 'https://issuer.wave32b.test';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

const enc = new TextEncoder();
const PDF_BYTES = enc.encode('%PDF-1.4\n% Wave 32B Client Portal Doc Request\n%%EOF\n');
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, ...enc.encode('[Content_Types].xml word/document.xml')]);
const XLSX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, ...enc.encode('[Content_Types].xml xl/workbook.xml')]);
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, ...enc.encode('readme.txt')]);
const CSV_BYTES = enc.encode('item,qty,amount\nDesign,1,5000000\n');
const TXT_BYTES = enc.encode('Ho so nghiem thu giai doan 1.\n');

const SVG_BYTES = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_BYTES = enc.encode('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const INLINE_SCRIPT_TXT = enc.encode('hello world <script>alert(1)</script>');
const XML_BYTES = enc.encode('<?xml version="1.0" encoding="UTF-8"?><root><x/></root>');
const ELF_BYTES = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
const GIF_BYTES = enc.encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 32B Slice 1: Client Portal Document Requests & Safe Tainted Upload Engine (#10250)', () => {
  const dbName = `ludy_test_w32b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let sessionKey: Buffer;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let otherOrgSlug = '';
  let projectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let taskId = '';

  const asUser = (who: Person): UserActor => ({ type: 'user', userId: who.id, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@w32b.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  const signToken = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(enc.encode(SECRET));

  const authHeaders = async (slug: string, who: Person) => ({
    authorization: `Bearer ${await signToken(who)}`,
    'x-ludy-org': slug,
  });

  async function createPortalLink(input: {
    projectId: string;
    label: string;
    allowedEmails?: string[];
  }) {
    const token = randomBytes(32).toString('base64url');
    const created = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: input.projectId,
        label: input.label,
        tokenHash: tokenSha256(token),
        ...(input.allowedEmails ? { allowedEmails: input.allowedEmails } : {}),
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { link: created.link, token };
  }

  async function uploadDoc(
    targetApp: ReturnType<typeof createHttpApp>,
    params: {
      token?: string;
      headerToken?: string;
      omitHeader?: boolean;
      requestId?: string;
      uploaderName?: string;
      bytes?: Uint8Array;
      extraFileBytes?: Uint8Array;
      filename?: string;
      mimeType?: string;
      sessionHeader?: string;
      cookieHeader?: string;
      query?: string;
      ip?: string;
    },
  ) {
    const form = new FormData();
    if (params.token !== undefined) form.append('token', params.token);
    if (params.requestId !== undefined) form.append('requestId', params.requestId);
    if (params.uploaderName !== undefined) form.append('uploaderName', params.uploaderName);
    if (params.bytes !== undefined) {
      form.append(
        'file',
        new Blob([new Uint8Array(params.bytes)], { type: params.mimeType ?? 'application/octet-stream' }),
        params.filename ?? 'doc.pdf',
      );
    }
    if (params.extraFileBytes !== undefined) {
      form.append(
        'file',
        new Blob([new Uint8Array(params.extraFileBytes)], { type: 'application/pdf' }),
        'extra.pdf',
      );
    }
    const headers: Record<string, string> = {};
    const effectiveHeaderToken = params.omitHeader ? undefined : (params.headerToken ?? params.token);
    if (effectiveHeaderToken !== undefined) headers[PORTAL_TOKEN_HEADER] = effectiveHeaderToken;
    if (params.sessionHeader !== undefined) headers[PORTAL_SESSION_HEADER] = params.sessionHeader;
    if (params.cookieHeader !== undefined) headers.cookie = params.cookieHeader;
    if (params.ip !== undefined) headers['x-forwarded-for'] = params.ip;
    return targetApp.request(`/api/projects/portal/document-request/upload${params.query ?? ''}`, {
      method: 'POST',
      headers,
      body: form,
    });
  }

  function buildHttpApp(over?: {
    docRequestUploadsPerMin?: number;
    docRequestTokenUploadsPerMin?: number;
    corsAllowedOrigins?: string;
  }) {
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
      ...(over?.corsAllowedOrigins ? { CORS_ALLOWED_ORIGINS: over.corsAllowedOrigins } : {}),
    });
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        otpRequest: new RateLimiter({ perMinute: 1000 }),
        emailOtpRequest: new RateLimiter({ perMinute: 1000 }),
        otpVerify: new RateLimiter({ perMinute: 1000 }),
        emailOtpVerify: new RateLimiter({ perMinute: 1000 }),
        feedback: new RateLimiter({ perMinute: 1000 }),
        docRequestUploads: new RateLimiter({ perMinute: over?.docRequestUploadsPerMin ?? 1000 }),
        docRequestTokenUploads: new RateLimiter({ perMinute: over?.docRequestTokenUploadsPerMin ?? 1000 }),
      },
    });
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
    await setRolePasswords(adminUrl, { ludy_app: 'w32b-app-pw', ludy_worker: 'w32b-worker-pw' });

    const login = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'w32b-app-pw');
    workerUrl = login('ludy_worker', 'w32b-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store })] });

    sessionKey = derivePortalSessionKey(undefined, SECRET);
    expect(sessionKey.byteLength).toBe(32);
    app = buildHttpApp({ corsAllowedOrigins: 'https://app.ludy.vn' });

    owner = await createPerson('owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave 32B')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Ngoai 32B')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
           ($1, $2, 'member'),
           ($1, $3, 'viewer'),
           ($1, $4, 'member')`,
        [orgId, member.id, viewer.id, outsider.id],
      );
      const r1 = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      const r2 = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [otherOrgId]);
      orgSlug = r1.rows[0]!.slug;
      otherOrgSlug = r2.rows[0]!.slug;
    });

    projectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Portal Doc Requests', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Bi Mat 32B', visibility: 'private' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    archivedProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Luu Tru 32B', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    taskId = (
      await rt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId, title: 'Hang muc cung cap ho so', assigneePositionId: null },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).taskId;

    await rt.execute(
      'projects.project.archive',
      { projectId: archivedProjectId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces manager CRUD, RBAC, archived/revoked guards, and safe portal_link_open_v2 projection without v1 drift', async () => {
    const { link, token } = await createPortalLink({ projectId, label: 'Cong Ho So Chinh' });
    const addedTask = await rt.execute<{ portalTask: { id: string } }>(
      'projects.portal.task.add',
      { portalLinkId: link.id, taskId, clientTitle: 'Ho so phap ly' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Non-manager member and viewer cannot create document requests.
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: link.id, title: 'Giay phep kinh doanh' },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );

    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: link.id, title: 'Giay phep kinh doanh' },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );

    // Owner creates linked and unlinked document requests.
    const req1 = await rt.execute<ProjectPortalDocRequestMutateResult>(
      'projects.portal.doc_request.create',
      {
        projectId,
        portalLinkId: link.id,
        portalTaskId: addedTask.portalTask.id,
        title: 'Giay phep kinh doanh (GPKD)',
        description: 'Ban scan PDF co dau do',
        dueOn: '2027-06-30',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(req1.request.status).toBe('requested');
    expect(req1.request.portalTaskId).toBe(addedTask.portalTask.id);
    expect(req1.request.dueOn).toBe('2027-06-30');
    expect(req1.request.tainted).toBe(true);
    expect('storageKey' in req1.request).toBe(false);
    expect('storage_key' in req1.request).toBe(false);
    expect('uploaderEmailHash' in req1.request).toBe(false);

    const listed = await rt.query<ProjectPortalDocRequestListResult>(
      'projects.portal.doc_request.list',
      { projectId, portalLinkId: link.id },
      { actor: asUser(owner), orgId },
    );
    expect(listed.canManage).toBe(true);
    expect(listed.requests).toHaveLength(1);
    expect(listed.requests[0]?.id).toBe(req1.request.id);

    // portalView (v2) returns documentRequests without storage_key / sha256 / uploader_email_hash.
    const viewV2: ProjectPortalPublicView | null = await portalView(rt, { token });
    expect(viewV2).not.toBeNull();
    expect(viewV2?.requiresEmailOtp).toBe(false);
    if (viewV2 && !viewV2.requiresEmailOtp) {
      expect(viewV2.documentRequests).toHaveLength(1);
      const item = viewV2.documentRequests![0]!;
      expect(item.id).toBe(req1.request.id);
      expect(item.title).toBe('Giay phep kinh doanh (GPKD)');
      expect(item.status).toBe('requested');
      expect('storageKey' in item).toBe(false);
      expect('sha256' in item).toBe(false);
      expect('uploaderEmailHash' in item).toBe(false);
    }

    // Legacy v1 portal_link_open remains untouched and valid (#8758).
    const viewV1 = await portalViewLegacyV1(rt, { token });
    expect(viewV1).not.toBeNull();
    expect(viewV1?.requiresEmailOtp).toBe(false);

    // Revoked link refuses creating new document requests.
    const revoked = await createPortalLink({ projectId, label: 'Cong Bi Thu Hoi' });
    await rt.execute(
      'projects.portal.link.revoke',
      { portalLinkId: revoked.link.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: revoked.link.id, title: 'Khong duoc tao' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_LINK_REVOKED',
    );

    // Expired link refuses creating new document requests.
    const expiredLink = await createPortalLink({ projectId, label: 'Cong Het Han' });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.portal_link SET expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [orgId, expiredLink.link.id],
      );
    });
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: expiredLink.link.id, title: 'Khong tao tren link het han' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_LINK_EXPIRED',
    );

    // Archived project refuses both creating new requests and client uploads to existing requests.
    const archivedLinkId = randomUUID();
    const archivedToken = randomBytes(32).toString('base64url');
    const archivedReqId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
         VALUES ($1, $2, $3, 'Cong Luu Tru', $4, now() + interval '7 days', $5)`,
        [orgId, archivedLinkId, archivedProjectId, tokenSha256(archivedToken), owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_document_request (org_id, id, project_id, portal_link_id, title, created_by)
         VALUES ($1, $2, $3, $4, 'Ho so du an luu tru', $5)`,
        [orgId, archivedReqId, archivedProjectId, archivedLinkId, owner.id],
      );
    });
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.create',
        { projectId: archivedProjectId, portalLinkId: archivedLinkId, title: 'Khong tao tren du an luu tru' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PROJECT_ARCHIVED',
    );
    const archivedBlobsBefore = store.blobs.size;
    const archivedUpload = await uploadDoc(app, {
      token: archivedToken,
      requestId: archivedReqId,
      bytes: PDF_BYTES,
      filename: 'archived.pdf',
    });
    expect(archivedUpload.status).toBe(404);
    expect(store.blobs.size).toBe(archivedBlobsBefore);
  });

  it('validates all 9 allowed magic-byte types, rejects SVG/HTML/XML/binary/oversize with zero orphan blobs, and handles reupload cleanup + review lifecycle', async () => {
    const { link, token } = await createPortalLink({ projectId, label: 'Cong Upload Da Dinh Dang' });

    // Query ?token= is strictly rejected (400) before any DB work.
    const queryTokRes = await uploadDoc(app, {
      token,
      requestId: randomUUID(),
      bytes: PDF_BYTES,
      filename: 'gpkd.pdf',
      query: `?token=${token}`,
    });
    expect(queryTokRes.status).toBe(400);
    expect((await queryTokRes.json()).code).toBe('PORTAL_QUERY_TOKEN_FORBIDDEN');

    // Mismatched header and form token -> opaque 404.
    const mismatchRes = await uploadDoc(app, {
      token,
      headerToken: randomBytes(32).toString('base64url'),
      requestId: randomUUID(),
      bytes: PDF_BYTES,
      filename: 'gpkd.pdf',
    });
    expect(mismatchRes.status).toBe(404);

    // Unknown token -> opaque 404.
    const unknownRes = await uploadDoc(app, {
      token: randomBytes(32).toString('base64url'),
      requestId: randomUUID(),
      bytes: PDF_BYTES,
      filename: 'gpkd.pdf',
    });
    expect(unknownRes.status).toBe(404);

    // Create a request to test rejection cases with ZERO persisted blobs.
    const rejectReq = (
      await rt.execute<ProjectPortalDocRequestMutateResult>(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: link.id, title: 'Kiem thu file cam' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).request;

    const blobCountBefore = store.blobs.size;
    // Active markup placed past byte 65536 inside a plain text file must still be caught.
    const lateScriptTxt = enc.encode(`${'a'.repeat(70 * 1024)}\n<script>alert(1)</script>`);
    const forbiddenCases: Array<{ name: string; bytes: Uint8Array; filename: string; mime: string }> = [
      { name: 'svg-as-svg', bytes: SVG_BYTES, filename: 'logo.svg', mime: 'image/svg+xml' },
      { name: 'svg-spoofed-png', bytes: SVG_BYTES, filename: 'logo.png', mime: 'image/png' },
      { name: 'html-as-txt', bytes: HTML_BYTES, filename: 'notes.txt', mime: 'text/plain' },
      { name: 'inline-script-txt', bytes: INLINE_SCRIPT_TXT, filename: 'readme.txt', mime: 'text/plain' },
      { name: 'late-script-past-64k', bytes: lateScriptTxt, filename: 'long.txt', mime: 'text/plain' },
      { name: 'js-ext-plain', bytes: TXT_BYTES, filename: 'payload.js', mime: 'text/plain' },
      { name: 'xml-file', bytes: XML_BYTES, filename: 'invoice.xml', mime: 'application/xml' },
      { name: 'elf-binary', bytes: ELF_BYTES, filename: 'bin.pdf', mime: 'application/pdf' },
      { name: 'gif-not-allowed', bytes: GIF_BYTES, filename: 'anim.gif', mime: 'image/gif' },
    ];
    for (const tc of forbiddenCases) {
      const res = await uploadDoc(app, {
        token,
        requestId: rejectReq.id,
        bytes: tc.bytes,
        filename: tc.filename,
        mimeType: tc.mime,
      });
      expect(res.status, `forbidden case ${tc.name}`).toBe(415);
      expect(store.blobs.size, `no orphan blob for ${tc.name}`).toBe(blobCountBefore);
    }

    // Multi-file upload: invalid token returns uniform opaque 404 (no 413 oracle); valid token returns 413 TOO_MANY_FILES.
    const multiBadTok = await uploadDoc(app, {
      token: randomBytes(32).toString('base64url'),
      requestId: rejectReq.id,
      bytes: PDF_BYTES,
      extraFileBytes: PDF_BYTES,
      filename: 'one.pdf',
    });
    expect(multiBadTok.status).toBe(404);
    const multiValidTok = await uploadDoc(app, {
      token,
      requestId: rejectReq.id,
      bytes: PDF_BYTES,
      extraFileBytes: PDF_BYTES,
      filename: 'one.pdf',
    });
    expect(multiValidTok.status).toBe(413);
    expect((await multiValidTok.json()).code).toBe('TOO_MANY_FILES');
    expect(store.blobs.size).toBe(blobCountBefore);

    // Empty file -> 400 NO_FILE.
    const emptyRes = await uploadDoc(app, {
      token,
      requestId: rejectReq.id,
      bytes: new Uint8Array(0),
      filename: 'empty.pdf',
      mimeType: 'application/pdf',
    });
    expect(emptyRes.status).toBe(400);
    expect(store.blobs.size).toBe(blobCountBefore);

    // Oversize file (> 10 MiB) -> 413 TOO_LARGE.
    const oversizeBytes = new Uint8Array(PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES + 1);
    oversizeBytes.set(PDF_BYTES, 0);
    const oversizeRes = await uploadDoc(app, {
      token,
      requestId: rejectReq.id,
      bytes: oversizeBytes,
      filename: 'huge.pdf',
      mimeType: 'application/pdf',
    });
    expect(oversizeRes.status).toBe(413);
    expect(store.blobs.size).toBe(blobCountBefore);

    // All 9 allowed magic-byte types succeed (testing header-only, form-field-only, and extension-spoof rewriting).
    const allowedCases: Array<{
      bytes: Uint8Array;
      filename: string;
      expectedMime: string;
      expectedExt: string;
      omitHeader?: boolean;
    }> = [
      { bytes: PDF_BYTES, filename: 'doc.html', expectedMime: 'application/pdf', expectedExt: '.pdf' },
      { bytes: PNG_BYTES, filename: 'img.svg', expectedMime: 'image/png', expectedExt: '.png', omitHeader: true },
      { bytes: JPEG_BYTES, filename: 'photo.jpg', expectedMime: 'image/jpeg', expectedExt: '.jpg' },
      { bytes: WEBP_BYTES, filename: 'banner.webp', expectedMime: 'image/webp', expectedExt: '.webp' },
      {
        bytes: DOCX_BYTES,
        filename: 'contract.docx',
        expectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        expectedExt: '.docx',
      },
      {
        bytes: XLSX_BYTES,
        filename: 'budget.xlsx',
        expectedMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        expectedExt: '.xlsx',
      },
      { bytes: CSV_BYTES, filename: 'table.csv', expectedMime: 'text/csv', expectedExt: '.csv' },
      { bytes: TXT_BYTES, filename: 'note.txt', expectedMime: 'text/plain', expectedExt: '.txt' },
      { bytes: ZIP_BYTES, filename: 'archive.exe', expectedMime: 'application/zip', expectedExt: '.zip' },
    ];

    let pdfRequestId = '';
    for (const tc of allowedCases) {
      const created = (
        await rt.execute<ProjectPortalDocRequestMutateResult>(
          'projects.portal.doc_request.create',
          { projectId, portalLinkId: link.id, title: `File ${tc.filename}` },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        )
      ).request;

      const res = await uploadDoc(app, {
        token,
        ...(tc.omitHeader !== undefined ? { omitHeader: tc.omitHeader } : {}),
        requestId: created.id,
        uploaderName: 'Nguyen Van Khach',
        bytes: tc.bytes,
        filename: tc.filename,
      });
      expect(res.status, `allowed ${tc.filename}`).toBe(201);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const body = (await res.json()) as { documentRequest: { status: string; contentType: string; filename: string } };
      expect(body.documentRequest.status).toBe('uploaded');
      expect(body.documentRequest.contentType).toBe(tc.expectedMime);
      expect(body.documentRequest.filename.endsWith(tc.expectedExt), `canonical ext for ${tc.filename}`).toBe(true);
      if (tc.expectedMime === 'application/pdf') pdfRequestId = created.id;
    }

    // Uploading again while status='uploaded' returns 409 DOC_REQUEST_ALREADY_UPLOADED and leaves zero orphan blobs.
    const countBeforeConflict = store.blobs.size;
    const conflictRes = await uploadDoc(app, {
      token,
      requestId: pdfRequestId,
      bytes: PDF_BYTES,
      filename: 'second.pdf',
    });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).code).toBe('DOC_REQUEST_ALREADY_UPLOADED');
    expect(store.blobs.size).toBe(countBeforeConflict);

    // Capture original storage_key before requesting reupload.
    const oldKey = await admin(async (c) => {
      const r = await c.query<{ storage_key: string; tainted: boolean }>(
        'SELECT storage_key, tainted FROM ludy_projects.portal_document_request WHERE org_id = $1 AND id = $2',
        [orgId, pdfRequestId],
      );
      expect(r.rows[0]?.tainted).toBe(true);
      return r.rows[0]!.storage_key;
    });
    expect(store.blobs.has(oldKey)).toBe(true);

    // SQL CHECK enforces tainted = true forever (cannot flip tainted to false).
    await expect(
      admin((c) =>
        c.query('UPDATE ludy_projects.portal_document_request SET tainted = false WHERE org_id = $1 AND id = $2', [
          orgId,
          pdfRequestId,
        ]),
      ),
    ).rejects.toThrow();

    // request_reupload requires a non-empty reuploadNote.
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.review',
        { projectId, requestId: pdfRequestId, action: 'request_reupload', reuploadNote: '   ' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'VALIDATION',
    );

    // Manager requests reupload with a note -> client uploads replacement -> old key is queued for cleanup!
    const reupReq = await rt.execute<ProjectPortalDocRequestMutateResult>(
      'projects.portal.doc_request.review',
      {
        projectId,
        requestId: pdfRequestId,
        action: 'request_reupload',
        reuploadNote: 'Ban scan bi mo, vui long gui lai ban ro net',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(reupReq.request.status).toBe('reupload_requested');
    expect(reupReq.request.reuploadNote).toBe('Ban scan bi mo, vui long gui lai ban ro net');

    // Cannot accept a request that is waiting for reupload (must be 'uploaded' first).
    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.review',
        { projectId, requestId: pdfRequestId, action: 'accept' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'DOC_REQUEST_NOT_REVIEWABLE',
    );

    const replacementPdf = enc.encode('%PDF-1.4\n% High-res replacement scan\n%%EOF\n');
    const reuploadRes = await uploadDoc(app, {
      token,
      requestId: pdfRequestId,
      uploaderName: 'Nguyen Van Khach',
      bytes: replacementPdf,
      filename: 'gpkd-v2.pdf',
    });
    expect(reuploadRes.status).toBe(201);

    const newKey = await admin(async (c) => {
      const r = await c.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_projects.portal_document_request WHERE org_id = $1 AND id = $2',
        [orgId, pdfRequestId],
      );
      return r.rows[0]!.storage_key;
    });
    expect(newKey).not.toBe(oldKey);
    expect(store.blobs.has(newKey)).toBe(true);

    // Worker cleanup sweep deletes the replaced blob and preserves the new blob.
    const swept = await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(store.blobs.has(oldKey)).toBe(false);
    expect(store.blobs.has(newKey)).toBe(true);

    // Manager accepts the uploaded document -> further uploads and reviews rejected with 409.
    const accepted = await rt.execute<ProjectPortalDocRequestMutateResult>(
      'projects.portal.doc_request.review',
      { projectId, requestId: pdfRequestId, action: 'accept' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(accepted.request.status).toBe('accepted');
    expect(accepted.request.reuploadNote).toBeNull();

    await expectErrorCode(
      rt.execute(
        'projects.portal.doc_request.review',
        { projectId, requestId: pdfRequestId, action: 'request_reupload', reuploadNote: 'Muon mo lai' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'DOC_REQUEST_NOT_REVIEWABLE',
    );

    const acceptedConflict = await uploadDoc(app, {
      token,
      requestId: pdfRequestId,
      bytes: PDF_BYTES,
      filename: 'too-late.pdf',
    });
    expect(acceptedConflict.status).toBe(409);
    expect((await acceptedConflict.json()).code).toBe('DOC_REQUEST_ALREADY_ACCEPTED');

    // Authenticated download serves verified bytes with strict attachment + sandbox CSP + nosniff headers.
    const dlOk = await app.request(`/api/projects/portal/document-requests/${pdfRequestId}/download`, {
      headers: await authHeaders(orgSlug, owner),
    });
    expect(dlOk.status).toBe(200);
    expect(dlOk.headers.get('content-type')).toBe('application/pdf');
    expect(dlOk.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(dlOk.headers.get('content-security-policy')).toContain('sandbox');
    expect(dlOk.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlOk.headers.get('cache-control')).toBe('private, no-store');
    expect(dlOk.headers.get('referrer-policy')).toBe('no-referrer');
    expect(new Uint8Array(await dlOk.arrayBuffer())).toEqual(replacementPdf);

    // Unauthenticated download -> 401.
    const dlNoAuth = await app.request(`/api/projects/portal/document-requests/${pdfRequestId}/download`);
    expect(dlNoAuth.status).toBe(401);

    // Extension token -> 403 FORBIDDEN.
    const extTok = newExtensionToken();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, created_by, device_name, token_hash, scopes, expires_at)
         VALUES ($1, $2, $3, $3, 'Test Ext', $4, ARRAY['meetings'], now() + interval '1 day')`,
        [orgId, randomUUID(), owner.id, extTok.hash],
      );
    });
    const dlExt = await app.request(`/api/projects/portal/document-requests/${pdfRequestId}/download`, {
      headers: { authorization: `Bearer ${extTok.value}`, 'x-ludy-org': orgSlug },
    });
    expect(dlExt.status).toBe(403);

    // Cross-org download -> 404.
    const dlCrossOrg = await app.request(`/api/projects/portal/document-requests/${pdfRequestId}/download`, {
      headers: await authHeaders(otherOrgSlug, otherOrgOwner),
    });
    expect(dlCrossOrg.status).toBe(404);

    // Deleting the request enqueues newKey into task_attachment_blob_cleanup and sweep removes the blob.
    await rt.execute(
      'projects.portal.doc_request.delete',
      { projectId, requestId: pdfRequestId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await sweepProjectTaskAttachmentBlobs({ workerDb, store, force: true });
    expect(store.blobs.has(newKey)).toBe(false);
  });

  it('enforces optional OTP session gate, stores HMAC uploader_email_hash without leaking raw email, and honors rate limits + CORS', async () => {
    const clientEmail = 'client-otp@example.test';
    const { link, token } = await createPortalLink({
      projectId,
      label: 'Cong OTP Doc Requests',
      allowedEmails: [clientEmail],
    });
    const docReq = (
      await rt.execute<ProjectPortalDocRequestMutateResult>(
        'projects.portal.doc_request.create',
        { projectId, portalLinkId: link.id, title: 'Hop dong da ky' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).request;

    // Upload without OTP session -> 401 PORTAL_OTP_REQUIRED and zero blob stored.
    const beforeOtpBlobs = store.blobs.size;
    const noOtpRes = await uploadDoc(app, {
      token,
      requestId: docReq.id,
      bytes: PDF_BYTES,
      filename: 'signed.pdf',
    });
    expect(noOtpRes.status).toBe(401);
    expect((await noOtpRes.json()).code).toBe('PORTAL_OTP_REQUIRED');
    expect(store.blobs.size).toBe(beforeOtpBlobs);

    // Request OTP, deliver via fake mailer to capture 6-digit code, verify OTP to get session header.
    const sentMails: OutboundMail[] = [];
    const fakeMailer: MailProvider = {
      name: 'fake',
      enabled: true,
      sendRetrySafety: 'never',
      send: async (m) => {
        sentMails.push(m);
        return { status: 'accepted', providerMessageId: randomUUID() };
      },
      parseWebhook: () => [],
    };

    const reqOtpRes = await app.request('/api/projects/portal/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, email: clientEmail }),
    });
    expect(reqOtpRes.status).toBe(200);

    const queuedMails = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND status = 'queued'
         ORDER BY created_at ASC`,
        [orgId],
      );
      return r.rows;
    });
    for (const row of queuedMails) {
      await runMailJob(
        {
          workerDb,
          runtime: workerRt,
          mailer: fakeMailer,
          templates: MAIL_TEMPLATES,
          publicUrl: 'http://localhost:8080',
          bounceDomain: DEFAULT_MESSAGE_ID_DOMAIN,
        },
        { orgId, messageId: row.id },
      );
    }
    const otpBody = sentMails.at(-1)?.text ?? sentMails.at(-1)?.html ?? '';
    const otpMatch = /\b(\d{6})\b/.exec(otpBody);
    expect(otpMatch, 'expected 6-digit OTP code in mail body').not.toBeNull();
    const otpCode = otpMatch![1]!;

    const verifyRes = await app.request('/api/projects/portal/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, email: clientEmail, code: otpCode }),
    });
    expect(verifyRes.status).toBe(200);
    const verifiedBody = (await verifyRes.json()) as { sessionToken: string };
    expect(verifiedBody.sessionToken).toBeTruthy();

    // Upload with verified OTP session header succeeds and records keyed HMAC uploader_email_hash.
    const otpUploadRes = await uploadDoc(app, {
      token,
      requestId: docReq.id,
      uploaderName: 'Khach Hang OTP',
      bytes: PDF_BYTES,
      filename: 'hop-dong-ky.pdf',
      sessionHeader: verifiedBody.sessionToken,
    });
    expect(otpUploadRes.status).toBe(201);

    const stored = await admin(async (c) => {
      const r = await c.query<{ uploader_email_hash: string | null }>(
        'SELECT uploader_email_hash FROM ludy_projects.portal_document_request WHERE org_id = $1 AND id = $2',
        [orgId, docReq.id],
      );
      return r.rows[0]!;
    });
    expect(stored.uploader_email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.uploader_email_hash).not.toContain(clientEmail);

    // Split-origin CORS preflight allows x-portal-token and x-ludy-portal-session.
    const preflight = await app.request('/api/projects/portal/document-request/upload', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.ludy.vn',
        'access-control-request-method': 'POST',
        'access-control-request-headers': `${PORTAL_TOKEN_HEADER}, ${PORTAL_SESSION_HEADER}`,
      },
    });
    expect(preflight.status).toBe(204);
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    expect(allowHeaders).toContain(PORTAL_TOKEN_HEADER);
    expect(allowHeaders).toContain(PORTAL_SESSION_HEADER);

    // Tight per-token rate limiter enforces 429 + retry-after before body parsing.
    const tightApp = buildHttpApp({ docRequestUploadsPerMin: 100, docRequestTokenUploadsPerMin: 1 });
    const rlFirst = await uploadDoc(tightApp, {
      token,
      requestId: docReq.id,
      bytes: PDF_BYTES,
      filename: 'rl1.pdf',
      ip: '198.51.100.77',
    });
    expect(rlFirst.status).not.toBe(429);
    const rlSecond = await uploadDoc(tightApp, {
      token,
      requestId: docReq.id,
      bytes: PDF_BYTES,
      filename: 'rl2.pdf',
      ip: '198.51.100.77',
    });
    expect(rlSecond.status).toBe(429);
    expect(Number(rlSecond.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('enforces private project RLS on list and download, PDPL erasure, and ludy_kernel.org_purge blob key deletion', async () => {
    // Private project portal link + uploaded document request.
    const { link: privLink, token: privToken } = await createPortalLink({
      projectId: privateProjectId,
      label: 'Cong Du An Bi Mat',
    });
    const privReq = (
      await rt.execute<ProjectPortalDocRequestMutateResult>(
        'projects.portal.doc_request.create',
        { projectId: privateProjectId, portalLinkId: privLink.id, title: 'Tai lieu mat' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).request;

    const privUp = await uploadDoc(app, {
      token: privToken,
      requestId: privReq.id,
      uploaderName: 'Doi tac M&A',
      bytes: PDF_BYTES,
      filename: 'nda-signed.pdf',
    });
    expect(privUp.status).toBe(201);

    // Non-member outsider cannot list or download private project document requests.
    await expectErrorCode(
      rt.query(
        'projects.portal.doc_request.list',
        { projectId: privateProjectId, portalLinkId: privLink.id },
        { actor: asUser(outsider), orgId },
      ),
      'PROJECT_NOT_FOUND',
    );

    const outsiderDl = await app.request(`/api/projects/portal/document-requests/${privReq.id}/download`, {
      headers: await authHeaders(orgSlug, outsider),
    });
    expect(outsiderDl.status).toBe(404);

    // Owner CAN download the private project document request.
    const ownerDl = await app.request(`/api/projects/portal/document-requests/${privReq.id}/download`, {
      headers: await authHeaders(orgSlug, owner),
    });
    expect(ownerDl.status).toBe(200);

    // PDPL erasure redacts title, description, reupload_note, filename, and uploader_name.
    const pdplEmail = `pdpl-target-${randomUUID().slice(0, 8)}@example.test`;
    const pdplReq = (
      await rt.execute<ProjectPortalDocRequestMutateResult>(
        'projects.portal.doc_request.create',
        {
          projectId: privateProjectId,
          portalLinkId: privLink.id,
          title: `Ho so ${pdplEmail}`,
          description: `Mo ta chua ${pdplEmail}`,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).request;
    await uploadDoc(app, {
      token: privToken,
      requestId: pdplReq.id,
      uploaderName: `Nguoi gui ${pdplEmail}`,
      bytes: PDF_BYTES,
      filename: `ho so ${pdplEmail} scan.pdf`,
    });
    await rt.execute(
      'projects.portal.doc_request.review',
      {
        projectId: privateProjectId,
        requestId: pdplReq.id,
        action: 'request_reupload',
        reuploadNote: `Gui lai cho ${pdplEmail}`,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const erasedRow = await admin(async (c) => {
      const r = await c.query<{
        title: string;
        description: string | null;
        reupload_note: string | null;
        filename: string | null;
        uploader_name: string | null;
      }>(
        `SELECT title, description, reupload_note, filename, uploader_name
         FROM ludy_projects.portal_document_request
         WHERE org_id = $1 AND id = $2`,
        [orgId, pdplReq.id],
      );
      return r.rows[0]!;
    });
    expect(erasedRow.title).not.toContain(pdplEmail);
    expect(erasedRow.description ?? '').not.toContain(pdplEmail);
    expect(erasedRow.reupload_note ?? '').not.toContain(pdplEmail);
    expect(erasedRow.filename ?? '').not.toContain(pdplEmail);
    expect(erasedRow.uploader_name ?? '').not.toContain(pdplEmail);

    // Org purge deletes portal_document_request before portal_link and removes uploaded blob from BlobStore.
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 32B');
    const purgeProj = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 32B', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeTok = randomBytes(32).toString('base64url');
    const purgeLinkCreated = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      { projectId: purgeProj, label: 'Cong Purge', tokenHash: tokenSha256(purgeTok) },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    const purgeLink = purgeLinkCreated.link;
    const purgeDocReq = (
      await rt.execute<ProjectPortalDocRequestMutateResult>(
        'projects.portal.doc_request.create',
        { projectId: purgeProj, portalLinkId: purgeLink.id, title: 'File se bi purge' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).request;

    const purgeUp = await uploadDoc(app, {
      token: purgeTok,
      requestId: purgeDocReq.id,
      bytes: PDF_BYTES,
      filename: 'purge-me.pdf',
    });
    expect(purgeUp.status).toBe(201);

    const purgeBlobKey = await admin(async (c) => {
      const r = await c.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_projects.portal_document_request WHERE org_id = $1 AND id = $2',
        [purgeOrgRes.orgId, purgeDocReq.id],
      );
      return r.rows[0]!.storage_key;
    });
    expect(store.blobs.has(purgeBlobKey)).toBe(true);

    // Move org to offboarding with aged export record so purgeOrg accepts it.
    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgRes.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [purgeOrgRes.orgId, new Date(Date.now() - daysAgo * dayMs), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, { ref: purgeOrgRes.orgId, reason: 'Wave 32B purge test' });
    expect(purgeOutcome.kind).toBe('purged');
    expect(store.blobs.has(purgeBlobKey)).toBe(false);

    const remaining = await admin(async (c) => {
      const r = await c.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM ludy_projects.portal_document_request WHERE org_id = $1',
        [purgeOrgRes.orgId],
      );
      return Number(r.rows[0]!.cnt);
    });
    expect(remaining).toBe(0);
  });
});
