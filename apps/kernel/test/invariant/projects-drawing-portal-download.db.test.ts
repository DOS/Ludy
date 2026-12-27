// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained HTTP edge security invariants for Wave 44B Slice 1 (#13028):
// Latest-only Client Portal drawing revision download via POST /api/projects/portal/deliverable/download.
//
// Invariants enforced:
//   1. Serves ONLY the active `portal_visible = true` drawing's current `approved_ifc` revision
//      for the portal link's own org and project, with hardened attachment security headers
//      (Content-Disposition: attachment, X-Content-Type-Options: nosniff, Cache-Control: no-store,
//      Referrer-Policy: no-referrer, X-Robots-Tag: noindex, nofollow, Content-Security-Policy).
//   2. Returns opaque 404 for every non-eligible target: draft, in_review, superseded,
//      hidden (portal_visible = false), archived drawing, archived project (other project),
//      sibling project, cross-org drawing revision, unknown UUID, and unentitled org.
//   3. Enforces strict resource-kind separation between `drawingRevisionId` and `attachmentId`
//      in both directions (opaque 404 on kind mismatch).
//   4. Fails closed with opaque 404 for revoked and expired portal links.
//   5. Enforces the email OTP gate (401 PORTAL_OTP_REQUIRED before verification or with a
//      wrong-token session header; 200 with security headers after valid OTP verification while
//      continuing to deny non-eligible revisions with 404).
//
// Part of the invariant suite: keep self-contained (import only workspace packages, app code under test, and ./fixtures/*).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  type ProjectDrawingMutateResult,
  type ProjectDrawingRevisionItem,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  projectTaskAttachmentKey,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { PROJECT_ATTACHMENT_CSP } from '../../src/project-attachments.ts';
import {
  derivePortalSessionKey,
  mintPortalSessionCookie,
} from '../../src/projects-portal.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-inv-w44b-portal-dl-0123456789abcdef';
const ISSUER = 'https://issuer.inv-w44b-pdl.test';
const enc = new TextEncoder();

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array, _contentType?: string) {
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

const PDF_R1 = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% w44b-inv-r1\n%%EOF\n');
const PDF_R2 = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% w44b-inv-r2-ifc\n%%EOF\n');
const PDF_DRAFT = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% w44b-inv-draft\n%%EOF\n');
const PDF_REVIEW = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% w44b-inv-review\n%%EOF\n');
const PDF_CURATED = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% w44b-inv-curated-att\n%%EOF\n');

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function assertHardenedDownloadHeaders(res: Response) {
  expect(res.headers.get('content-type')).toBe('application/pdf');
  expect(res.headers.get('content-disposition')).toContain('attachment');
  expect(res.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
}

suite('invariant (#13028): Client Portal drawing revision download authorization, kind separation, link lifecycle, and OTP gate', () => {
  const dbName = `ludy_inv_w44b_pdl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let appUnentitled: ReturnType<typeof createHttpApp>;
  let sessionKey: Buffer;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let otherOrgOwner: Person;
  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let otherOrgSlug = '';
  let projectId = '';
  let siblingProjectId = '';
  let archivedProjectId = '';
  let otherOrgProjectId = '';

  let openToken = '';
  let openLinkId = '';
  let otpToken = '';
  let otpLinkId = '';
  let otpLinkExpiresAt = '';
  const otpEmail = 'khach-hang-inv-ifc@example.test';

  let pubR1SupersededId = '';
  let pubR2CurrentIfcId = '';
  let pubR3DraftId = '';
  let pubR4ReviewId = '';
  let hiddenIfcId = '';
  let archivedDrawingIfcId = '';
  let archivedProjectIfcId = '';
  let siblingIfcId = '';
  let otherOrgIfcId = '';
  let curatedAttachmentId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  const exec = <T>(who: Person, command: string, input: unknown, targetOrg = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrg, idempotencyKey: randomUUID() });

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@inv-w44b-pdl.test`;
    const id = await upsertIdentity(db, {
      issuer: ISSUER,
      subject,
      email,
      name: `User ${tag}`,
    });
    return { id, subject, email };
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

  async function uploadRevision(
    who: Person,
    targetProjectId: string,
    drawingId: string,
    bytes: Uint8Array,
    filename: string,
    opts: { revisionCode: string; status?: 'draft' | 'in_review'; slug?: string },
  ): Promise<ProjectDrawingRevisionItem> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), filename);
    form.append('revisionCode', opts.revisionCode);
    if (opts.status) form.append('status', opts.status);
    const res = await app.request(
      `/api/projects/${targetProjectId}/drawings/${drawingId}/revisions`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await mintJwt(who)}`,
          'x-ludy-org': opts.slug ?? orgSlug,
          origin: 'http://localhost:8080',
        },
        body: form,
      },
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { revision: ProjectDrawingRevisionItem };
    return json.revision;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN! });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const u = new URL(ADMIN!);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' });

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'inv-app-pw';
    const appUrl = appU.toString();

    appPool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(appPool);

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
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Inv Drawing Portal Org A')).orgId;
    orgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      return r.rows[0]!.slug;
    });

    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Inv Drawing Portal Org B')).orgId;
    otherOrgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [otherOrgId]);
      return r.rows[0]!.slug;
    });

    projectId = (await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Main Project',
      visibility: 'org',
    })).projectId;
    siblingProjectId = (await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Sibling Project',
      visibility: 'org',
    })).projectId;
    archivedProjectId = (await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Archived Project',
      visibility: 'org',
    })).projectId;
    otherOrgProjectId = (await exec<{ projectId: string }>(
      otherOrgOwner,
      'projects.project.create',
      { name: 'Other Org Project', visibility: 'org' },
      otherOrgId,
    )).projectId;

    // 1. Active portal_visible drawing with superseded R1, current approved_ifc R2, draft R3, in_review R4
    const pubDrawing = (await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
      projectId,
      drawingNumber: 'INV-A-101',
      title: 'Public Portal Drawing',
      discipline: 'architectural',
      portalVisible: true,
    })).drawing;
    const pubR1 = await uploadRevision(owner, projectId, pubDrawing.id, PDF_R1, 'inv-r1.pdf', {
      revisionCode: 'R1',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: pubDrawing.id,
      revisionId: pubR1.id,
    });
    pubR1SupersededId = pubR1.id;

    const pubR2 = await uploadRevision(owner, projectId, pubDrawing.id, PDF_R2, 'inv-r2-ifc.pdf', {
      revisionCode: 'R2',
      status: 'in_review',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: pubDrawing.id,
      revisionId: pubR2.id,
    });
    pubR2CurrentIfcId = pubR2.id;

    const pubR3 = await uploadRevision(owner, projectId, pubDrawing.id, PDF_DRAFT, 'inv-r3-draft.pdf', {
      revisionCode: 'R3-DRAFT',
      status: 'draft',
    });
    pubR3DraftId = pubR3.id;

    const pubR4 = await uploadRevision(owner, projectId, pubDrawing.id, PDF_REVIEW, 'inv-r4-review.pdf', {
      revisionCode: 'R4-REVIEW',
      status: 'in_review',
    });
    pubR4ReviewId = pubR4.id;

    // 2. Hidden (portal_visible = false) active drawing with approved_ifc
    const hiddenDrawing = (await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
      projectId,
      drawingNumber: 'INV-S-201',
      title: 'Hidden Drawing',
      discipline: 'structural',
      portalVisible: false,
    })).drawing;
    const hiddenIfc = await uploadRevision(owner, projectId, hiddenDrawing.id, PDF_R1, 'hidden-ifc.pdf', {
      revisionCode: 'R1',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: hiddenDrawing.id,
      revisionId: hiddenIfc.id,
    });
    hiddenIfcId = hiddenIfc.id;

    // 3. Archived drawing on active project with approved_ifc
    const archDrawing = (await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
      projectId,
      drawingNumber: 'INV-M-301',
      title: 'Archived Drawing',
      discipline: 'mep',
      portalVisible: true,
    })).drawing;
    const archDrawingIfc = await uploadRevision(owner, projectId, archDrawing.id, PDF_R1, 'arch-drawing-ifc.pdf', {
      revisionCode: 'R1',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: archDrawing.id,
      revisionId: archDrawingIfc.id,
    });
    await exec(owner, 'projects.drawing.archive', {
      projectId,
      drawingId: archDrawing.id,
      status: 'archived',
    });
    archivedDrawingIfcId = archDrawingIfc.id;

    // 4. Active portal_visible drawing on a project that is then archived
    const archProjDrawing = (await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
      projectId: archivedProjectId,
      drawingNumber: 'INV-AP-302',
      title: 'Archived Project Drawing',
      discipline: 'architectural',
      portalVisible: true,
    })).drawing;
    const archProjIfc = await uploadRevision(owner, archivedProjectId, archProjDrawing.id, PDF_R1, 'arch-proj-ifc.pdf', {
      revisionCode: 'R1',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId: archivedProjectId,
      drawingId: archProjDrawing.id,
      revisionId: archProjIfc.id,
    });
    await exec(owner, 'projects.project.archive', { projectId: archivedProjectId });
    archivedProjectIfcId = archProjIfc.id;

    // 5. Sibling project active portal_visible drawing with approved_ifc
    const sibDrawing = (await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
      projectId: siblingProjectId,
      drawingNumber: 'INV-SIB-401',
      title: 'Sibling Project Drawing',
      discipline: 'architectural',
      portalVisible: true,
    })).drawing;
    const sibIfc = await uploadRevision(owner, siblingProjectId, sibDrawing.id, PDF_R1, 'sib-ifc.pdf', {
      revisionCode: 'R1',
    });
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId: siblingProjectId,
      drawingId: sibDrawing.id,
      revisionId: sibIfc.id,
    });
    siblingIfcId = sibIfc.id;

    // 6. Cross-org active portal_visible drawing with approved_ifc
    const otherDrawing = (await exec<ProjectDrawingMutateResult>(
      otherOrgOwner,
      'projects.drawing.create',
      {
        projectId: otherOrgProjectId,
        drawingNumber: 'INV-OTH-501',
        title: 'Cross-Org Drawing',
        discipline: 'architectural',
        portalVisible: true,
      },
      otherOrgId,
    )).drawing;
    const otherIfc = await uploadRevision(
      otherOrgOwner,
      otherOrgProjectId,
      otherDrawing.id,
      PDF_R1,
      'other-org-ifc.pdf',
      { revisionCode: 'R1', slug: otherOrgSlug },
    );
    await exec(
      otherOrgOwner,
      'projects.drawing_revision.approve_ifc',
      { projectId: otherOrgProjectId, drawingId: otherDrawing.id, revisionId: otherIfc.id },
      otherOrgId,
    );
    otherOrgIfcId = otherIfc.id;

    // 7. Curated task deliverable attachment on projectId for bidirectional kind-mismatch checks
    const t1 = await exec<{ projectId: string; taskId: string }>(owner, 'projects.task.create', {
      projectId,
      title: 'Curated Deliverable Task',
      assigneePositionId: null,
    });
    const ptRow = await admin((c) =>
      c.query<{ id: string }>(
        'SELECT id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3',
        [orgId, projectId, t1.taskId],
      ),
    );
    const projectTaskId = ptRow.rows[0]!.id;
    curatedAttachmentId = randomUUID();
    await store.put(projectTaskAttachmentKey(orgId, curatedAttachmentId), PDF_CURATED, 'application/pdf');
    await exec(owner, 'projects.task.attachment.create', {
      attachmentId: curatedAttachmentId,
      projectId,
      projectTaskId,
      filename: 'curated-deliverable.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF_CURATED.byteLength,
      sha256: sha256Hex(PDF_CURATED),
      storageKey: projectTaskAttachmentKey(orgId, curatedAttachmentId),
    });
    await exec(owner, 'projects.attachment.set_portal_curated', {
      projectId,
      attachmentId: curatedAttachmentId,
      portalCurated: true,
    });

    // 8. Portal links (open + OTP-gated)
    openToken = randomBytes(32).toString('base64url');
    const openLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Open Portal Link',
      tokenHash: tokenSha256(openToken),
      expiresInDays: 30,
    });
    openLinkId = openLink.link.id;
    await exec(owner, 'projects.portal.task.add', {
      portalLinkId: openLinkId,
      taskId: t1.taskId,
      clientTitle: 'Curated Deliverable Task',
    });

    otpToken = randomBytes(32).toString('base64url');
    const otpLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'OTP Portal Link',
      tokenHash: tokenSha256(otpToken),
      expiresInDays: 30,
      allowedEmails: [otpEmail],
    });
    otpLinkId = otpLink.link.id;
    otpLinkExpiresAt = otpLink.link.expiresAt;
  });

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await root.end();
    }
  });

  it('serves only current approved_ifc of active portal_visible drawings with hardened headers and denies all non-eligible revisions, kind mismatches, and unentitled orgs with opaque 404', async () => {
    // Current approved_ifc of active portal_visible drawing succeeds with hardened headers
    const okRes = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(okRes.status).toBe(200);
    assertHardenedDownloadHeaders(okRes);
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(PDF_R2);

    // Every non-eligible target MUST return opaque 404
    const deniedTargets: ReadonlyArray<readonly [string, string]> = [
      ['superseded revision', pubR1SupersededId],
      ['draft revision', pubR3DraftId],
      ['in_review revision', pubR4ReviewId],
      ['hidden drawing (portal_visible=false)', hiddenIfcId],
      ['archived drawing', archivedDrawingIfcId],
      ['archived project drawing', archivedProjectIfcId],
      ['sibling project drawing', siblingIfcId],
      ['cross-org drawing', otherOrgIfcId],
      ['unknown UUID', randomUUID()],
    ];
    for (const [label, blockedId] of deniedTargets) {
      const blocked = await app.request('/api/projects/portal/deliverable/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: openToken, drawingRevisionId: blockedId }),
      });
      expect(blocked.status, `expected opaque 404 for ${label}`).toBe(404);
    }

    // Strict bidirectional kind separation: attachmentId vs drawingRevisionId
    const attOk = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, attachmentId: curatedAttachmentId }),
    });
    expect(attOk.status).toBe(200);
    expect(new Uint8Array(await attOk.arrayBuffer())).toEqual(PDF_CURATED);

    const drawingAsAttachment = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, attachmentId: pubR2CurrentIfcId }),
    });
    expect(drawingAsAttachment.status).toBe(404);

    const attachmentAsDrawing = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, drawingRevisionId: curatedAttachmentId }),
    });
    expect(attachmentAsDrawing.status).toBe(404);

    // Unentitled org returns opaque 404
    const unentitled = await appUnentitled.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(unentitled.status).toBe(404);
  });

  it('denies revoked and expired portal links with opaque 404', async () => {
    const revocableToken = randomBytes(32).toString('base64url');
    const revocableLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Revocable Link',
      tokenHash: tokenSha256(revocableToken),
      expiresInDays: 30,
    });
    const beforeRevoke = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: revocableToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(beforeRevoke.status).toBe(200);

    await exec(owner, 'projects.portal.link.revoke', { portalLinkId: revocableLink.link.id });
    const afterRevoke = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: revocableToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(afterRevoke.status).toBe(404);

    const expirableToken = randomBytes(32).toString('base64url');
    const expirableLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Expirable Link',
      tokenHash: tokenSha256(expirableToken),
      expiresInDays: 30,
    });
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_link SET expires_at = pg_catalog.now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [orgId, expirableLink.link.id],
      ),
    );
    const afterExpire = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: expirableToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(afterExpire.status).toBe(404);
  });

  it('enforces email OTP gate (401 before verification or wrong-token session, 200 with hardened headers after verification, 404 for non-eligible revisions even when verified)', async () => {
    const unverified = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(unverified.status).toBe(401);
    expect(((await unverified.json()) as { code?: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // Session cookie minted for a different token hash MUST be rejected with 401
    const wrongTokenCookie = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLinkId,
      tokenHash: tokenSha256(openToken),
      emailHash: sha256Hex(otpEmail),
      linkExpiresAt: otpLinkExpiresAt,
    });
    const wrongSession = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_SESSION_HEADER]: wrongTokenCookie.value,
      },
      body: JSON.stringify({ token: otpToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(wrongSession.status).toBe(401);
    expect(((await wrongSession.json()) as { code?: string }).code).toBe('PORTAL_OTP_REQUIRED');

    // Valid OTP session serves 200 with hardened headers for current approved_ifc
    const validCookie = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLinkId,
      tokenHash: tokenSha256(otpToken),
      emailHash: sha256Hex(otpEmail),
      linkExpiresAt: otpLinkExpiresAt,
    });
    const verified = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_SESSION_HEADER]: validCookie.value,
      },
      body: JSON.stringify({ token: otpToken, drawingRevisionId: pubR2CurrentIfcId }),
    });
    expect(verified.status).toBe(200);
    assertHardenedDownloadHeaders(verified);
    expect(new Uint8Array(await verified.arrayBuffer())).toEqual(PDF_R2);

    // Even with valid OTP, non-eligible revisions remain strictly 404
    for (const blockedId of [pubR1SupersededId, pubR3DraftId, pubR4ReviewId, hiddenIfcId, archivedDrawingIfcId, otherOrgIfcId]) {
      const stillBlocked = await app.request('/api/projects/portal/deliverable/download', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PORTAL_SESSION_HEADER]: validCookie.value,
        },
        body: JSON.stringify({ token: otpToken, drawingRevisionId: blockedId }),
      });
      expect(stillBlocked.status).toBe(404);
    }
  });
});
