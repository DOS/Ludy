// SPDX-License-Identifier: AGPL-3.0-only
// Wave 38A Slice 1 (#12078): Comprehensive PG17 + HTTP Edge DB integration tests for:
//   1. Deliverable Proof CRUD, RBAC, archive lock, and revision-required portal publish guard
//   2. Isolated revision upload/download (PNG/JPEG/WebP/PDF magic-byte allowlist, SVG/HTML rejection
//      with zero orphan blobs, canonical filename extension rewrite, attachment CSP/nosniff headers)
//   3. Coordinate pin markup creation, bounds validation, resolve/reopen, link_task (create & link existing),
//      and ON DELETE SET NULL on task deletion
//   4. Private project visibility isolation and cross-org RLS denial
//   5. Client Portal Proofing HTTP Edge: portal_link_open_v2 sanitization, POST /api/projects/portal/proof/{file,pin,decide}
//      with x-portal-token header, stale revision 409, approved lock 409, OTP cookie/header gating (401),
//      and uniform opaque 404 on portal_visible = false, revoked link, disabled projects app, or unentitled org
//   6. PDPL erasure across all 8 free-text columns, offboarding export hash omission, and ludy_kernel.org_purge cleanup.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  zProjectPortalProofDecideResult,
  zProjectPortalProofPinCreateResult,
  zProjectProofArchiveResult,
  zProjectProofDetail,
  zProjectProofListResult,
  zProjectProofMutateResult,
  zProjectProofPinLinkTaskResult,
  zProjectProofPinMutateResult,
  zProjectProofRevisionUploadResult,
  type ProjectPortalLinkMutateResult,
  type ProjectProofArchiveResult,
  type ProjectProofDetail,
  type ProjectProofListResult,
  type ProjectProofMutateResult,
  type ProjectProofPinLinkTaskResult,
  type ProjectProofPinMutateResult,
  type ProjectProofRevisionUploadResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  projectTaskAttachmentKey,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { PROJECT_ATTACHMENT_CSP } from '../src/project-attachments.ts';
import {
  derivePortalSessionKey,
  mintPortalSessionCookie,
  portalView,
} from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave38a-s1-deliverable-proofing-0123456789';
const ISSUER = 'https://issuer.wave38a.test';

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
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const PDF_TWO_PAGES_BYTES = enc.encode(
  '%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 /Kids [2 0 R 3 0 R] >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF\n',
);
const COMPRESSED_OBJSTM_PAYLOAD = deflateSync(
  enc.encode('10 0 << /Type /Pages /Count 3 /Kids [11 0 R 12 0 R 13 0 R] >>'),
);
const PDF_COMPRESSED_THREE_PAGES_BYTES = Buffer.concat([
  Buffer.from('%PDF-1.5\n1 0 obj << /Type /ObjStm /Filter /FlateDecode /N 1 /First 5 >>\nstream\n', 'latin1'),
  COMPRESSED_OBJSTM_PAYLOAD,
  Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
]);
const SVG_BYTES = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_BYTES = enc.encode('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');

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

suite('Wave 38A Slice 1 (#12078): Visual Deliverable Proofing, Revision Versioning, Pinned Markup & Client Portal Routes', () => {
  const dbName = `ludy_w38a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let appUnentitled: ReturnType<typeof createHttpApp>;
  let sessionKey: Buffer;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let member: Person;
  let viewer: Person;
  let otherOwner: Person;

  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let projectId = '';
  let privateProjectId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const exec = <T>(who: Person, command: string, input: unknown, targetOrg = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrg, idempotencyKey: randomUUID() });

  const query = <T>(who: Person, name: string, input: unknown, targetOrg = orgId) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId: targetOrg });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@w38a-s1.test`;
    const id = await upsertIdentity(db, {
      issuer: ISSUER,
      subject,
      email,
      name: `User ${tag}`,
    });
    return { id, subject, email };
  }

  async function inviteAndJoin(inviter: Person, who: Person, role: 'admin' | 'member' | 'viewer') {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(who) },
    );
  }

  const mintJwt = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(enc.encode(SECRET));

  const authHeaders = async (who: Person, slug = orgSlug) => ({
    authorization: `Bearer ${await mintJwt(who)}`,
    'x-ludy-org': slug,
    origin: 'http://localhost:8080',
  });

  async function uploadRevision(
    who: Person,
    targetProjectId: string,
    proofId: string,
    bytes: Uint8Array,
    filename: string,
    declaredType = 'application/octet-stream',
    notes?: string,
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: declaredType }), filename);
    if (notes !== undefined) {
      form.append('notes', notes);
    }
    const headers: Record<string, string> = { ...(await authHeaders(who)) };
    const res = await app.request(`/api/projects/${targetProjectId}/proofs/${proofId}/revisions`, {
      method: 'POST',
      body: form,
      headers,
    });
    const body = (await res.json().catch(() => null)) as
      | ProjectProofRevisionUploadResult
      | { code?: string; message?: string }
      | null;
    return { status: res.status, body, headers: res.headers };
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

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();

    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';
    workerUrl = workerU.toString();

    appPool = createPool({ connectionString: appUrl, max: 8 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    const registry = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped,
            deployment: shipped,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    };
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => ['full'],
    }).register(registry);
    const unentitledRt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => [],
    }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
    });
    sessionKey = derivePortalSessionKey(undefined, config.AUTH_JWT_SECRET);
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
    });
    appUnentitled = createHttpApp({
      config,
      runtime: unentitledRt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
    });

    owner = await createPerson('owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    otherOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Studio Thiet Ke Minh Chau')).orgId;
    orgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      return r.rows[0]!.slug;
    });
    await inviteAndJoin(owner, member, 'member');
    await inviteAndJoin(owner, viewer, 'viewer');

    otherOrgId = (await createOrg(rt, asUser(otherOwner), 'Agency Khac')).orgId;

    projectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Bo nhan dien thuong hieu Q4',
        visibility: 'org',
        ownerUserId: owner.id,
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an noi bo rieng tu',
        visibility: 'private',
        ownerUserId: owner.id,
      })
    ).projectId;
  }, 60_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('supports internal proof CRUD, revision upload/download with magic-byte enforcement, pins, task links, and RBAC', async () => {
    // Viewer and non-manager member cannot create proof (manager-only)
    await expectErrorCode(
      exec(viewer, 'projects.proof.create', {
        projectId,
        title: 'Viewer attempt',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.proof.create', {
        projectId,
        title: 'Member attempt',
      }),
      'FORBIDDEN',
    );

    // Cannot create with portalVisible: true when 0 revisions exist
    await expectErrorCode(
      exec(owner, 'projects.proof.create', {
        projectId,
        title: 'Zero revision portal attempt',
        portalVisible: true,
      }),
      'PROJECT_PROOF_NO_REVISION',
    );

    // Manager (owner) creates a proof (PRF-001)
    const created = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: 'Key Visual Tet 2027',
        description: 'Ban thiet ke chinh cho chien dich Tet',
        deliverableKind: 'design',
        portalVisible: false,
      }),
    );
    expect(created.proof.code).toBe('PRF-001');
    expect(created.proof.status).toBe('draft');
    expect(created.proof.currentRevisionNo).toBe(0);
    expect(created.proof.portalVisible).toBe(false);

    // Cannot publish to portal before uploading at least 1 revision
    await expectErrorCode(
      exec(owner, 'projects.proof.update', {
        projectId,
        proofId: created.proof.id,
        portalVisible: true,
      }),
      'PROJECT_PROOF_NO_REVISION',
    );

    // Reject spoofed SVG & HTML uploads with zero orphan blobs
    const blobsBeforeBad = store.blobs.size;
    const badSvg = await uploadRevision(owner, projectId, created.proof.id, SVG_BYTES, 'evil.png', 'image/png');
    expect(badSvg.status).toBe(415);
    const badHtml = await uploadRevision(owner, projectId, created.proof.id, HTML_BYTES, 'evil.pdf', 'application/pdf');
    expect(badHtml.status).toBe(415);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // Viewer & plain member cannot upload revision (403, zero orphan blobs)
    const viewerUpload = await uploadRevision(viewer, projectId, created.proof.id, PNG_BYTES, 'viewer.png', 'image/png');
    expect(viewerUpload.status).toBe(403);
    const memberUpload = await uploadRevision(member, projectId, created.proof.id, PNG_BYTES, 'member.png', 'image/png');
    expect(memberUpload.status).toBe(403);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    // Upload valid PNG with deceptive .svg filename -> canonicalized to .png and multipart notes persisted
    const rev1Res = await uploadRevision(
      owner,
      projectId,
      created.proof.id,
      PNG_BYTES,
      'hero-banner.svg',
      'image/png',
      'Phien ban dau tien cho khach xem',
    );
    expect(rev1Res.status).toBe(201);
    const rev1 = zProjectProofRevisionUploadResult.parse(rev1Res.body);
    expect(rev1.revision.revisionNo).toBe(1);
    expect(rev1.revision.filename).toBe('hero-banner.png');
    expect(rev1.revision.contentType).toBe('image/png');
    expect(rev1.revision.pageCount).toBe(1);
    expect(rev1.revision.notes).toBe('Phien ban dau tien cho khach xem');
    expect(rev1.proof.currentRevisionNo).toBe(1);
    expect(rev1.proof.status).toBe('in_review');

    // Internal download returns bytes with strict attachment security headers
    const dlRes = await app.request(`/api/projects/proofs/revisions/${rev1.revision.id}`, {
      headers: await authHeaders(viewer),
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('image/png');
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlRes.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(dlRes.headers.get('content-disposition')).toContain('attachment');
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Upload multi-page PDF with compressed ObjStm as revision 2 (detects 3 pages)
    const rev2Res = await uploadRevision(
      owner,
      projectId,
      created.proof.id,
      PDF_COMPRESSED_THREE_PAGES_BYTES,
      'brand-deck.pdf',
      'application/pdf',
    );
    expect(rev2Res.status).toBe(201);
    const rev2 = zProjectProofRevisionUploadResult.parse(rev2Res.body);
    expect(rev2.revision.revisionNo).toBe(2);
    expect(rev2.revision.pageCount).toBe(3);
    expect(rev2.proof.currentRevisionNo).toBe(2);

    // Crafted unclosed-dictionary PDF payload completes in linear time (ReDoS regression guard)
    const adversarialPdf = Buffer.from(`%PDF-1.4\n<<${'/Type/Pages '.repeat(50_000)}\n%%EOF`, 'latin1');
    const advProof = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: 'Adversarial PDF Timing Check',
        deliverableKind: 'document',
      }),
    );
    const t0 = Date.now();
    const advUpload = await uploadRevision(
      owner,
      projectId,
      advProof.proof.id,
      adversarialPdf,
      'adversarial.pdf',
      'application/pdf',
    );
    const elapsedMs = Date.now() - t0;
    expect(advUpload.status).toBe(201);
    expect(elapsedMs).toBeLessThan(1500);

    // Hybrid PDF (2 uncompressed /Page objects + compressed /ObjStm /Count 3) returns 3 pages
    const hybridCompressedBody = deflateSync(Buffer.from('10 0\n<< /Type /Pages /Count 3 >>', 'latin1'));
    const hybridPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode /Length ${hybridCompressedBody.length} >>\nstream\n`,
        'latin1',
      ),
      hybridCompressedBody,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ]);
    const hybridUpload = await uploadRevision(
      owner,
      projectId,
      advProof.proof.id,
      hybridPdf,
      'hybrid.pdf',
      'application/pdf',
    );
    expect(hybridUpload.status).toBe(201);
    expect(zProjectProofRevisionUploadResult.parse(hybridUpload.body).revision.pageCount).toBe(3);

    // Turning proof back to draft clears portalVisible; omitting status on an existing draft still blocks portalVisible: true
    await exec(owner, 'projects.proof.update', {
      projectId,
      proofId: advProof.proof.id,
      status: 'draft',
    });
    await expectErrorCode(
      exec(owner, 'projects.proof.update', {
        projectId,
        proofId: advProof.proof.id,
        portalVisible: true,
      }),
      'VALIDATION',
    );
    await exec(owner, 'projects.proof.archive', { projectId, proofId: advProof.proof.id });

    // Invalid pin pageNo (> pageCount) rejected
    await expectErrorCode(
      exec(member, 'projects.proof.pin_create', {
        projectId,
        proofId: created.proof.id,
        revisionId: rev2.revision.id,
        pageNo: 4,
        xPct: '50.0000',
        yPct: '50.0000',
        body: 'Trang 4 khong ton tai',
      }),
      'VALIDATION',
    );

    // Member creates pin on page 2 (never leaks member email even when display_name is null)
    const pin1 = zProjectProofPinMutateResult.parse(
      await exec<ProjectProofPinMutateResult>(member, 'projects.proof.pin_create', {
        projectId,
        proofId: created.proof.id,
        revisionId: rev2.revision.id,
        pageNo: 2,
        xPct: '25.5',
        yPct: '75.125',
        body: 'Doi mau chu tieu de sang xanh dam',
      }),
    );
    expect(pin1.pin.pinNo).toBe(1);
    expect(pin1.pin.authorKind).toBe('member');
    expect(pin1.pin.authorName).not.toContain('@');
    expect(pin1.pin.tainted).toBe(false);

    // Resolve pin
    const resolvedPin = zProjectProofPinMutateResult.parse(
      await exec<ProjectProofPinMutateResult>(member, 'projects.proof.pin_resolve', {
        projectId,
        proofId: created.proof.id,
        pinId: pin1.pin.id,
        status: 'resolved',
      }),
    );
    expect(resolvedPin.pin.status).toBe('resolved');
    expect(resolvedPin.pin.resolvedAt).not.toBeNull();

    // Link pin to a newly created project task, refuse double-link, and verify ON DELETE SET NULL
    const linked = zProjectProofPinLinkTaskResult.parse(
      await exec<ProjectProofPinLinkTaskResult>(member, 'projects.proof.pin_link_task', {
        projectId,
        proofId: created.proof.id,
        pinId: pin1.pin.id,
      }),
    );
    expect(linked.createdTask).toBe(true);
    expect(linked.pin.linkedTaskId).toBe(linked.taskId);

    await expectErrorCode(
      exec(member, 'projects.proof.pin_link_task', {
        projectId,
        proofId: created.proof.id,
        pinId: pin1.pin.id,
      }),
      'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
    );

    await exec(owner, 'projects.task.remove', { projectId, taskId: linked.taskId });
    const detailAfterTaskDelete = zProjectProofDetail.parse(
      await query<ProjectProofDetail>(member, 'projects.proof.get', {
        projectId,
        proofId: created.proof.id,
      }),
    );
    const refreshedPin = detailAfterTaskDelete.pins.find((p) => p.id === pin1.pin.id);
    expect(refreshedPin?.linkedTaskId).toBeNull();

    // Archive lock on a second proof
    const created2 = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: 'Proof tam luu tru',
      }),
    );
    const archived = zProjectProofArchiveResult.parse(
      await exec<ProjectProofArchiveResult>(owner, 'projects.proof.archive', {
        projectId,
        proofId: created2.proof.id,
      }),
    );
    expect(archived.archived).toBe(true);
    expect(archived.proof.status).toBe('archived');
    await expectErrorCode(
      exec(owner, 'projects.proof.update', {
        projectId,
        proofId: created2.proof.id,
        title: 'Should fail',
      }),
      'PROJECT_PROOF_ARCHIVED',
    );

    const listed = zProjectProofListResult.parse(
      await query<ProjectProofListResult>(viewer, 'projects.proof.list', {
        projectId,
        includeArchived: false,
      }),
    );
    expect(listed.items.map((i) => i.id)).toContain(created.proof.id);
    expect(listed.items.map((i) => i.id)).not.toContain(created2.proof.id);
  });

  it('enforces private project visibility and cross-org RLS isolation', async () => {
    const privProof = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId: privateProjectId,
        title: 'Private Deck',
      }),
    );

    // Uninvited member cannot see private project proof
    await expectErrorCode(
      query(member, 'projects.proof.get', { projectId: privateProjectId, proofId: privProof.proof.id }),
      'PROJECT_NOT_FOUND',
    );

    // Other org cannot see org1's proof
    await expectErrorCode(
      query(otherOwner, 'projects.proof.get', { projectId, proofId: privProof.proof.id }, otherOrgId),
      'PROJECT_NOT_FOUND',
    );
  });

  it('serves Client Portal proofing routes with uniform 404 gating, OTP binding, stale-revision 409, and 1-click sign-off', async () => {
    const proofRes = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: 'Landing Page Hero',
        deliverableKind: 'design',
        portalVisible: false,
      }),
    );
    const proofId = proofRes.proof.id;
    const rev1 = zProjectProofRevisionUploadResult.parse(
      (await uploadRevision(owner, projectId, proofId, PNG_BYTES, 'v1.png', 'image/png')).body,
    ).revision;
    const rev2 = zProjectProofRevisionUploadResult.parse(
      (await uploadRevision(owner, projectId, proofId, PDF_TWO_PAGES_BYTES, 'v2.pdf', 'application/pdf')).body,
    ).revision;

    // Create a view-only link (allowClientFeedback = false) and an interactive link (allowClientFeedback = true)
    const viewOnlyToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Client View-Only Portal',
      tokenHash: tokenSha256(viewOnlyToken),
      expiresInDays: 30,
      allowClientFeedback: false,
    });

    const token = randomBytes(32).toString('base64url');
    const link = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Client Review Portal',
      tokenHash: tokenSha256(token),
      expiresInDays: 30,
      allowClientFeedback: true,
    });

    // While portalVisible = false: proofs key omitted for rolling-deploy safety and uniform 404 on portal routes
    const viewHidden = await portalView(rt, { token });
    expect(viewHidden).not.toBeNull();
    if (viewHidden && !viewHidden.requiresEmailOtp) {
      expect(viewHidden.proofs).toBeUndefined();
    }
    const hiddenFileRes = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ revisionId: rev2.id }),
    });
    expect(hiddenFileRes.status).toBe(404);

    // Enable portalVisible = true
    await exec(owner, 'projects.proof.update', {
      projectId,
      proofId,
      portalVisible: true,
    });

    // View-only link can read /proof/file (200) but cannot create pins or decide (403 PORTAL_FEEDBACK_DISABLED)
    const viewOnlyFile = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: viewOnlyToken },
      body: JSON.stringify({ revisionId: rev2.id }),
    });
    expect(viewOnlyFile.status).toBe(200);
    const viewOnlyPin = await app.request('/api/projects/portal/proof/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: viewOnlyToken },
      body: JSON.stringify({
        proofId,
        revisionId: rev2.id,
        pageNo: 1,
        xPct: '10',
        yPct: '10',
        body: 'Should be blocked on view-only link',
        authorName: 'Viewer',
      }),
    });
    expect(viewOnlyPin.status).toBe(403);
    const viewOnlyDecide = await app.request('/api/projects/portal/proof/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: viewOnlyToken },
      body: JSON.stringify({
        proofId,
        revisionId: rev2.id,
        decision: 'approved',
        decidedByName: 'Viewer',
      }),
    });
    expect(viewOnlyDecide.status).toBe(403);

    // Query-string token rejected 400
    const queryTokenRes = await app.request(`/api/projects/portal/proof/file?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revisionId: rev2.id }),
    });
    expect(queryTokenRes.status).toBe(400);

    // portal_link_open_v2 exposes sanitized proof (no storageKey, sha256, linkedTaskId, email hashes)
    const viewOpen = await portalView(rt, { token });
    expect(viewOpen).not.toBeNull();
    expect(viewOpen?.requiresEmailOtp).toBe(false);
    if (viewOpen && !viewOpen.requiresEmailOtp) {
      const portalProof = viewOpen.proofs?.find((p) => p.id === proofId);
      expect(portalProof).toBeDefined();
      expect(portalProof?.revisions.length).toBe(2);
      const rawJson = JSON.stringify(portalProof);
      expect(rawJson).not.toContain('storageKey');
      expect(rawJson).not.toContain('sha256');
      expect(rawJson).not.toContain('linkedTaskId');
      expect(rawJson).not.toContain('EmailHash');
    }

    // POST /api/projects/portal/proof/file streams rev2 bytes with strict security headers
    const fileRes = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ revisionId: rev2.id }),
    });
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get('content-type')).toBe('application/pdf');
    expect(fileRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(fileRes.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(fileRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(new Uint8Array(await fileRes.arrayBuffer())).toEqual(PDF_TWO_PAGES_BYTES);

    // POST /api/projects/portal/proof/pin creates tainted client pin
    const pinRes = await app.request('/api/projects/portal/proof/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        proofId,
        revisionId: rev2.id,
        pageNo: 2,
        xPct: '42.2500',
        yPct: '18.7500',
        body: 'Tang kich thuoc logo len 15%',
        authorName: 'Chi Lan (Khach hang)',
      }),
    });
    expect(pinRes.status).toBe(201);
    const createdPin = zProjectPortalProofPinCreateResult.parse(await pinRes.json());
    expect(createdPin.pin.authorKind).toBe('client');
    expect(createdPin.pin.tainted).toBe(true);
    expect(createdPin.pin.xPct).toBe('42.2500');

    // Converting a tainted client pin into a project task preserves tainted = true on ludy_kernel.task
    const taintedTaskLink = zProjectProofPinLinkTaskResult.parse(
      await exec<ProjectProofPinLinkTaskResult>(member, 'projects.proof.pin_link_task', {
        projectId,
        proofId,
        pinId: createdPin.pin.id,
      }),
    );
    expect(taintedTaskLink.createdTask).toBe(true);
    const kernelTaskTainted = await admin(async (c) => {
      const r = await c.query<{ tainted: boolean }>(
        `SELECT tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, taintedTaskLink.taskId],
      );
      return r.rows[0]?.tainted;
    });
    expect(kernelTaskTainted).toBe(true);

    // Stale revision decide (rev1 instead of current rev2) -> 409 PROJECT_PROOF_REVISION_STALE
    const staleDecideRes = await app.request('/api/projects/portal/proof/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        proofId,
        revisionId: rev1.id,
        decision: 'approved',
        decidedByName: 'Chi Lan',
      }),
    });
    expect(staleDecideRes.status).toBe(409);
    const staleBody = (await staleDecideRes.json()) as { code?: string };
    expect(staleBody.code).toBe('PROJECT_PROOF_REVISION_STALE');

    // Request changes on latest rev2 -> 200, tainted = true
    const reqChangesRes = await app.request('/api/projects/portal/proof/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        proofId,
        revisionId: rev2.id,
        decision: 'changes_requested',
        decidedByName: 'Chi Lan',
        decisionNote: 'Sua logo theo ghim #1',
      }),
    });
    expect(reqChangesRes.status).toBe(200);
    const reqChanges = zProjectPortalProofDecideResult.parse(await reqChangesRes.json());
    expect(reqChanges.proof.status).toBe('changes_requested');
    expect(reqChanges.proof.decidedVia).toBe('portal');
    expect(reqChanges.proof.tainted).toBe(true);

    // Upload rev3 -> status resets to in_review; client 1-click approves rev3 -> approved lock
    const rev3 = zProjectProofRevisionUploadResult.parse(
      (await uploadRevision(owner, projectId, proofId, PNG_BYTES, 'v3-final.png', 'image/png')).body,
    ).revision;
    const approveRes = await app.request('/api/projects/portal/proof/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        proofId,
        revisionId: rev3.id,
        decision: 'approved',
        decidedByName: 'Chi Lan',
        decisionNote: 'Chot duyet ban v3 de san xuat',
      }),
    });
    expect(approveRes.status).toBe(200);
    const approved = zProjectPortalProofDecideResult.parse(await approveRes.json());
    expect(approved.proof.status).toBe('approved');
    expect(approved.proof.decisionRevisionId).toBe(rev3.id);

    // Portal pin & decisions write system audit_event and outbox_event rows
    const portalAuditAndOutbox = await admin(async (c) => {
      const audits = await c.query<{ command: string }>(
        `SELECT command FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command IN ('projects.proof.portal_pin_create', 'projects.proof.portal_decide')`,
        [orgId],
      );
      const outbox = await c.query<{ type: string }>(
        `SELECT type FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type IN ('projects.proof.pin_created', 'projects.proof.decided')`,
        [orgId],
      );
      return {
        auditCommands: audits.rows.map((r) => r.command),
        outboxTypes: outbox.rows.map((r) => r.type),
      };
    });
    expect(portalAuditAndOutbox.auditCommands).toContain('projects.proof.portal_pin_create');
    expect(portalAuditAndOutbox.auditCommands).toContain('projects.proof.portal_decide');
    expect(portalAuditAndOutbox.outboxTypes).toContain('projects.proof.pin_created');
    expect(portalAuditAndOutbox.outboxTypes).toContain('projects.proof.decided');

    // Verify internal decisionNote is masked (null) in portalView, while portal decisionNote remains visible
    const internalNoteProof = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: 'Internal Sign-off Privacy Proof',
        deliverableKind: 'design',
      }),
    );
    const internalRev = zProjectProofRevisionUploadResult.parse(
      (await uploadRevision(owner, projectId, internalNoteProof.proof.id, PNG_BYTES, 'internal-v1.png', 'image/png'))
        .body,
    ).revision;
    await exec(owner, 'projects.proof.update', {
      projectId,
      proofId: internalNoteProof.proof.id,
      portalVisible: true,
    });
    await exec(owner, 'projects.proof.decide', {
      projectId,
      proofId: internalNoteProof.proof.id,
      revisionId: internalRev.id,
      decision: 'approved',
      decisionNote: 'Internal staff note - do not expose to client portal',
    });
    const viewAfterDecisions = await portalView(rt, { token });
    expect(viewAfterDecisions).not.toBeNull();
    if (viewAfterDecisions && !viewAfterDecisions.requiresEmailOtp) {
      const portalDecidedView = viewAfterDecisions.proofs?.find((p) => p.id === proofId);
      expect(portalDecidedView?.decidedVia).toBe('portal');
      expect(portalDecidedView?.decisionNote).toBe('Chot duyet ban v3 de san xuat');
      const internalDecidedView = viewAfterDecisions.proofs?.find((p) => p.id === internalNoteProof.proof.id);
      expect(internalDecidedView?.decidedVia).toBe('internal');
      expect(internalDecidedView?.decisionNote).toBeNull();
    }

    // Further portal pins after approval return 409 PROJECT_PROOF_ALREADY_APPROVED
    const pinAfterApprove = await app.request('/api/projects/portal/proof/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        proofId,
        revisionId: rev3.id,
        pageNo: 1,
        xPct: '10',
        yPct: '10',
        body: 'Muon sua them',
        authorName: 'Chi Lan',
      }),
    });
    expect(pinAfterApprove.status).toBe(409);

    // OTP-gated portal link requires verified portal session cookie/header (401 -> 200)
    const otpToken = randomBytes(32).toString('base64url');
    const otpLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'OTP Protected Portal',
      tokenHash: tokenSha256(otpToken),
      expiresInDays: 30,
      allowedEmails: ['client-otp@example.com'],
    });
    const otpUnauth = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: otpToken },
      body: JSON.stringify({ revisionId: rev3.id }),
    });
    expect(otpUnauth.status).toBe(401);
    const otpUnauthBody = (await otpUnauth.json()) as { code?: string };
    expect(otpUnauthBody.code).toBe('PORTAL_OTP_REQUIRED');

    const otpSession = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLink.link.id,
      tokenHash: tokenSha256(otpToken),
      emailHash: sha256Hex('client-otp@example.com'),
      linkExpiresAt: otpLink.link.expiresAt,
    });
    const otpAuthed = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: otpToken,
        [PORTAL_SESSION_HEADER]: otpSession.value,
      },
      body: JSON.stringify({ revisionId: rev3.id }),
    });
    expect(otpAuthed.status).toBe(200);

    // Uniform 404 when org lacks projects entitlement
    const unentitledRes = await appUnentitled.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ revisionId: rev3.id }),
    });
    expect(unentitledRes.status).toBe(404);

    // Uniform 404 when projects app is toggled off, then restore
    try {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['projects']::text[] WHERE org_id = $1`, [orgId]),
      );
      const appOffRes = await app.request('/api/projects/portal/proof/file', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
        body: JSON.stringify({ revisionId: rev3.id }),
      });
      expect(appOffRes.status).toBe(404);
    } finally {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]),
      );
    }

    // Uniform 404 when portal link is revoked
    await exec(owner, 'projects.portal.link.revoke', { portalLinkId: link.link.id });
    const revokedRes = await app.request('/api/projects/portal/proof/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ revisionId: rev3.id }),
    });
    expect(revokedRes.status).toBe(404);
  });

  it('redacts all 8 proof PII columns on PDPL erasure, omits email hashes in offboarding export, and purges cleanly in org_purge', async () => {
    const pdplEmail = 'pdpl-proof-999@example.com';
    const pdplProof = zProjectProofMutateResult.parse(
      await exec<ProjectProofMutateResult>(owner, 'projects.proof.create', {
        projectId,
        title: `Banner cho ${pdplEmail}`,
        description: `Mo ta rieng cho ${pdplEmail}`,
      }),
    ).proof;
    const pdplRev = zProjectProofRevisionUploadResult.parse(
      (
        await uploadRevision(
          owner,
          projectId,
          pdplProof.id,
          PNG_BYTES,
          `brief ${pdplEmail} v1.png`,
          'image/png',
          `Ghi chu ${pdplEmail}`,
        )
      ).body,
    ).revision;
    await exec(owner, 'projects.proof.update', {
      projectId,
      proofId: pdplProof.id,
      portalVisible: true,
    });
    const pdplToken = randomBytes(32).toString('base64url');
    const link = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'PDPL Proof Link',
      tokenHash: tokenSha256(pdplToken),
      expiresInDays: 30,
      allowClientFeedback: true,
      allowedEmails: [pdplEmail],
    });
    const otpSession = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: link.link.id,
      tokenHash: tokenSha256(pdplToken),
      emailHash: sha256Hex(pdplEmail),
      linkExpiresAt: link.link.expiresAt,
    });
    const pinRes = await app.request('/api/projects/portal/proof/pin', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: pdplToken,
        [PORTAL_SESSION_HEADER]: otpSession.value,
      },
      body: JSON.stringify({
        proofId: pdplProof.id,
        revisionId: pdplRev.id,
        pageNo: 1,
        xPct: '15.0',
        yPct: '20.0',
        body: `Gop y cua ${pdplEmail}`,
        authorName: pdplEmail,
      }),
    });
    expect(pinRes.status).toBe(201);
    const createdPin = zProjectPortalProofPinCreateResult.parse(await pinRes.json()).pin;
    const decRes = await app.request('/api/projects/portal/proof/decide', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: pdplToken,
        [PORTAL_SESSION_HEADER]: otpSession.value,
      },
      body: JSON.stringify({
        proofId: pdplProof.id,
        revisionId: pdplRev.id,
        decision: 'approved',
        decidedByName: pdplEmail,
        decisionNote: `Chot boi ${pdplEmail}`,
      }),
    });
    expect(decRes.status).toBe(200);

    // Offboarding export snapshot includes all 3 tables and strictly omits email hashes
    const snapshotOf = async (table: string) => {
      const out: Array<Record<string, unknown>> = [];
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'org-export' }, orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) {
            out.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      );
      return out;
    };
    const exportedProofs = await snapshotOf('projects.project_deliverable_proof');
    const exportedRevs = await snapshotOf('projects.project_deliverable_proof_revision');
    const exportedPins = await snapshotOf('projects.project_deliverable_proof_pin');
    const exportedProof = exportedProofs.find((r) => r.id === pdplProof.id);
    expect(exportedProof).toBeDefined();
    expect('decided_by_email_hash' in (exportedProof ?? {})).toBe(false);
    expect(exportedRevs.some((r) => r.id === pdplRev.id)).toBe(true);
    const exportedPin = exportedPins.find((r) => r.id === createdPin.id);
    expect(exportedPin).toBeDefined();
    expect('author_email_hash' in (exportedPin ?? {})).toBe(false);

    // PDPL erasure redacts all 8 free-text columns cleanly without CHECK violations
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin(async (c) => {
      const p = await c.query<{
        title: string;
        description: string | null;
        decision_note: string | null;
        decided_by_name: string | null;
      }>(
        `SELECT title, description, decision_note, decided_by_name
           FROM ludy_projects.project_deliverable_proof
          WHERE org_id = $1 AND id = $2`,
        [orgId, pdplProof.id],
      );
      const r = await c.query<{ filename: string; notes: string | null }>(
        `SELECT filename, notes
           FROM ludy_projects.project_deliverable_proof_revision
          WHERE org_id = $1 AND id = $2`,
        [orgId, pdplRev.id],
      );
      const pn = await c.query<{ body: string; author_name: string }>(
        `SELECT body, author_name
           FROM ludy_projects.project_deliverable_proof_pin
          WHERE org_id = $1 AND id = $2`,
        [orgId, createdPin.id],
      );
      return { proof: p.rows[0]!, rev: r.rows[0]!, pin: pn.rows[0]! };
    });
    for (const val of [
      afterErase.proof.title,
      afterErase.proof.description,
      afterErase.proof.decision_note,
      afterErase.proof.decided_by_name,
      afterErase.rev.filename,
      afterErase.rev.notes,
      afterErase.pin.body,
      afterErase.pin.author_name,
    ]) {
      expect(val ?? '').not.toContain(pdplEmail);
    }

    // org_purge deletes all 3 tables cleanly in FK order and deletes proof revision blobs
    const purgeOwner = await createPerson('purge-owner-38a');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 38A');
    const purgeOrgId = purgeOrgRes.orgId;
    const purgeProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 38A', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeProof = (
      await rt.execute<ProjectProofMutateResult>(
        'projects.proof.create',
        { projectId: purgeProjectId, title: 'Proof to purge' },
        { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
      )
    ).proof;
    const purgeRevId = randomUUID();
    const purgeKey = projectTaskAttachmentKey(purgeOrgId, purgeRevId);
    await store.put(purgeKey, PNG_BYTES);
    await rt.execute(
      'projects.proof.revision_add',
      {
        revisionId: purgeRevId,
        projectId: purgeProjectId,
        proofId: purgeProof.id,
        filename: 'purge.png',
        contentType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        sha256: sha256Hex(PNG_BYTES),
        storageKey: purgeKey,
        pageCount: 1,
        notes: null,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.proof.pin_create',
      {
        projectId: purgeProjectId,
        proofId: purgeProof.id,
        revisionId: purgeRevId,
        pageNo: 1,
        xPct: '10',
        yPct: '20',
        body: 'Pin to purge',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeOrgId,
      reason: 'Wave 38A purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');
    expect(store.blobs.has(purgeKey)).toBe(false);

    const remaining = await admin(async (c) => {
      const p = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_deliverable_proof WHERE org_id = $1`,
        [purgeOrgId],
      );
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_deliverable_proof_revision WHERE org_id = $1`,
        [purgeOrgId],
      );
      const pn = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_deliverable_proof_pin WHERE org_id = $1`,
        [purgeOrgId],
      );
      return Number(p.rows[0]?.n ?? 0) + Number(r.rows[0]?.n ?? 0) + Number(pn.rows[0]?.n ?? 0);
    });
    expect(remaining).toBe(0);
  });
});
