// SPDX-License-Identifier: AGPL-3.0-only
// Wave 44B Slice 1 (#13028): Comprehensive PG17 + HTTP Edge DB integration tests for:
//   1. Drawing & Revision Register CRUD, case-insensitive uniqueness, atomic IFC approval/supersede,
//      immutability enforcement, archived/template guards, and RBAC
//   2. Isolated revision file upload/download (PDF/PNG/JPEG/WebP magic-byte allowlist, PDF byte integrity,
//      raster EXIF stripping, SVG/HTML rejection, blob rollback on DB failure, attachment CSP/nosniff headers)
//   3. Private project visibility isolation and cross-org 404 denial
//   4. Latest-only Client Portal exposure via portal_link_open_v2 and POST /api/projects/portal/deliverable/download
//      (strictly serving ONLY active portal_visible drawings' current approved_ifc revision; zero leaks of
//      draft, in_review, superseded, hidden, archived, sibling-project, cross-org, review_note, or storage_key;
//      OTP 401 gate and unentitled 404)
//   5. PDPL erasure skipping immutable approved_ifc/superseded revisions cleanly, offboarding export tables,
//      and ludy_kernel.org_purge full row + blob cleanup.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectDrawingDeleteResult,
  zProjectDrawingDetail,
  zProjectDrawingListResult,
  zProjectDrawingMutateResult,
  zProjectDrawingRevisionDeleteResult,
  zProjectDrawingRevisionListResult,
  zProjectDrawingRevisionMutateResult,
  type ProjectDrawingDeleteResult,
  type ProjectDrawingDetail,
  type ProjectDrawingListResult,
  type ProjectDrawingMutateResult,
  type ProjectDrawingRevisionDeleteResult,
  type ProjectDrawingRevisionItem,
  type ProjectDrawingRevisionListResult,
  type ProjectDrawingRevisionMutateResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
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
import { portalView } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave44b-s1-drawing-revisions-0123456789abcdef';
const ISSUER = 'https://issuer.wave44b.test';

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

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function containsAscii(bytes: Uint8Array, needle: string): boolean {
  const target = enc.encode(needle);
  if (target.byteLength === 0 || target.byteLength > bytes.byteLength) return false;
  outer: for (let i = 0; i <= bytes.byteLength - target.byteLength; i += 1) {
    for (let j = 0; j < target.byteLength; j += 1) {
      if (bytes[i + j] !== target[j]) continue outer;
    }
    return true;
  }
  return false;
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.byteLength; i += 1) {
    crc = PNG_CRC_TABLE[(crc ^ out[i]!) & 0xff]! ^ (crc >>> 8);
  }
  view.setUint32(8 + data.byteLength, (crc ^ 0xffffffff) >>> 0, false);
  return out;
}

function buildValidPng(): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, 16, false);
  view.setUint32(4, 8, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return concatBytes(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', Uint8Array.of(0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01)),
    buildPngChunk('IEND', new Uint8Array(0)),
  );
}

function buildJpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  out[0] = 0xff;
  out[1] = marker;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint16(2, payload.byteLength + 2, false);
  out.set(payload, 4);
  return out;
}

function buildValidJpeg(preSofSegments: Uint8Array[] = []): Uint8Array {
  const dqt = new Uint8Array(65);
  dqt.fill(1, 1);
  const sof = Uint8Array.of(8, 0, 8, 0, 16, 1, 1, 0x11, 0);
  const dht = new Uint8Array(19);
  dht[2] = 2;
  dht[18] = 1;
  return concatBytes(
    Uint8Array.of(0xff, 0xd8),
    ...preSofSegments,
    buildJpegSegment(0xdb, dqt),
    buildJpegSegment(0xc0, sof),
    buildJpegSegment(0xc4, dht),
    buildJpegSegment(0xda, Uint8Array.of(1, 1, 0, 0, 0x3f, 0)),
    Uint8Array.of(0xaa, 0xff, 0x00, 0xbb),
    Uint8Array.of(0xff, 0xd9),
  );
}

function buildRiffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.byteLength & 1;
  const out = new Uint8Array(8 + data.byteLength + pad);
  for (let i = 0; i < 4; i += 1) out[i] = fourcc.charCodeAt(i);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, data.byteLength, true);
  out.set(data, 8);
  return out;
}

function buildValidWebp(chunks: Uint8Array[]): Uint8Array {
  const body = concatBytes(...chunks);
  const header = new Uint8Array(12);
  header.set(enc.encode('RIFF'), 0);
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true);
  header.set(enc.encode('WEBP'), 8);
  return concatBytes(header, body);
}

const VALID_VP8_PAYLOAD = Uint8Array.of(
  0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x10, 0x00, 0x08, 0x00,
  0x00, 0x34, 0x25, 0xa4, 0x00, 0x03, 0x70, 0x00, 0xfe, 0xfb, 0x94, 0x00, 0x00, 0x00, 0x00, 0x00,
);
const PNG_BYTES = buildValidPng();
const JPEG_WITH_GPS_COMMENT = buildValidJpeg([
  buildJpegSegment(0xfe, enc.encode('SECRET-EXIF-GPS-LAT-10.7769-LON-106.7009')),
]);
const WEBP_BYTES = buildValidWebp([buildRiffChunk('VP8 ', VALID_VP8_PAYLOAD)]);
const PDF_BYTES_R1 = enc.encode('%PDF-1.4\n% Drawing R1\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
const PDF_BYTES_R2 = enc.encode('%PDF-1.4\n% Drawing R2 IFC\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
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

suite('Wave 44B Slice 1 (#13028): Project Drawing & Document Revision Register Backend, Storage & Latest-Only Client Portal', () => {
  const dbName = `ludy_w44b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let regularMember: Person;
  let viewer: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let otherOrgSlug = '';
  let projectId = '';
  let siblingProjectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let templateProjectId = '';
  let otherOrgProjectId = '';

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w44b-s1.test`;
    const id = await upsertIdentity(db, {
      issuer: ISSUER,
      subject,
      email,
      name: `User ${tag}`,
    });
    return { id, subject, email };
  }

  async function inviteAndJoin(
    inviter: Person,
    who: Person,
    role: 'admin' | 'member' | 'viewer',
    targetOrg = orgId,
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId: targetOrg, idempotencyKey: randomUUID() },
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
    drawingId: string,
    bytes: Uint8Array,
    filename: string,
    opts: {
      revisionCode: string;
      status?: string;
      changeSummary?: string;
      reviewNote?: string;
      declaredType?: string;
      slug?: string;
      clientUploadToken?: string;
      extraHeaders?: Record<string, string>;
    },
  ) {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(bytes)], { type: opts.declaredType ?? 'application/octet-stream' }),
      filename,
    );
    form.append('revisionCode', opts.revisionCode);
    if (opts.status !== undefined) form.append('status', opts.status);
    if (opts.changeSummary !== undefined) form.append('changeSummary', opts.changeSummary);
    if (opts.reviewNote !== undefined) form.append('reviewNote', opts.reviewNote);
    if (opts.clientUploadToken !== undefined) form.append('clientUploadToken', opts.clientUploadToken);
    const res = await app.request(`/api/projects/${targetProjectId}/drawings/${drawingId}/revisions`, {
      method: 'POST',
      body: form,
      headers: {
        ...(await authHeaders(who, opts.slug ?? orgSlug)),
        ...opts.extraHeaders,
      },
    });
    const body = (await res.json().catch(() => null)) as
      | { revision?: ProjectDrawingRevisionItem; code?: string; message?: string }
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
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
    });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('pm-member');
    regularMember = await createPerson('member');
    viewer = await createPerson('viewer');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Kien truc Minh Tam')).orgId;
    orgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      return r.rows[0]!.slug;
    });
    await inviteAndJoin(owner, adminUser, 'admin');
    await inviteAndJoin(owner, projectOwnerMember, 'member');
    await inviteAndJoin(owner, regularMember, 'member');
    await inviteAndJoin(owner, viewer, 'viewer');

    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Xay dung Khac')).orgId;
    otherOrgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [otherOrgId]);
      return r.rows[0]!.slug;
    });

    projectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Biet thu Thao Dien',
        visibility: 'org',
        ownerUserId: projectOwnerMember.id,
      })
    ).projectId;

    siblingProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Van phong Quan 1',
        visibility: 'org',
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an Rieng tu',
        visibility: 'private',
      })
    ).projectId;

    archivedProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an Da luu tru',
        visibility: 'org',
      })
    ).projectId;
    await exec(owner, 'projects.project.archive', { projectId: archivedProjectId });

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project
           (org_id, id, name, owner_user_id, visibility, status, is_template)
         VALUES ($1, $2, 'Mau Du an Noi that', $3, 'org', 'active', true)`,
        [orgId, templateProjectId, owner.id],
      );
    });

    otherOrgProjectId = (
      await exec<{ projectId: string }>(
        otherOrgOwner,
        'projects.project.create',
        { name: 'Du an Cong ty Khac', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces drawing CRUD, case-insensitive uniqueness, optimistic concurrency, template/archive guards, and RBAC', async () => {
    // Non-owner member and viewer are blocked from mutating
    await expectErrorCode(
      exec(regularMember, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'ARC-101',
        title: 'Mat bang tang 1',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(viewer, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'ARC-101',
        title: 'Mat bang tang 1',
      }),
      'FORBIDDEN',
    );

    // Template and archived project mutations are refused
    await expectErrorCode(
      exec(owner, 'projects.drawing.create', {
        projectId: templateProjectId,
        drawingNumber: 'ARC-TPL',
        title: 'Khong duoc phep tren mau',
      }),
      'PROJECT_TEMPLATE_FORBIDDEN',
    );
    await expectErrorCode(
      exec(owner, 'projects.drawing.create', {
        projectId: archivedProjectId,
        drawingNumber: 'ARC-ARC',
        title: 'Khong duoc phep tren du an luu tru',
      }),
      'PROJECT_ARCHIVED',
    );

    // Project owner member can create
    const created = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(projectOwnerMember, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'ARC-101',
        title: 'Mat bang kien truc tang 1',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:50',
        description: 'Ban ve thi cong tang tret',
        portalVisible: false,
      }),
    );
    expect(created.drawing.drawingNumber).toBe('ARC-101');
    expect(created.drawing.status).toBe('active');
    expect(created.drawing.portalVisible).toBe(false);

    // Case-insensitive duplicate drawingNumber fails 409
    await expectErrorCode(
      exec(adminUser, 'projects.drawing.create', {
        projectId,
        drawingNumber: '  arc-101  ',
        title: 'Trung so hieu',
      }),
      'PROJECT_DRAWING_NUMBER_TAKEN',
    );

    // Update with stale expectedUpdatedAt fails 409
    await expectErrorCode(
      exec(adminUser, 'projects.drawing.update', {
        projectId,
        drawingId: created.drawing.id,
        title: 'Cap nhat loi thoi',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      }),
      'PROJECT_DRAWING_STALE',
    );

    // Valid update succeeds
    const updated = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(adminUser, 'projects.drawing.update', {
        projectId,
        drawingId: created.drawing.id,
        title: 'Mat bang kien truc tang 1 (cap nhat)',
        portalVisible: true,
        expectedUpdatedAt: created.drawing.updatedAt,
      }),
    );
    expect(updated.drawing.title).toBe('Mat bang kien truc tang 1 (cap nhat)');
    expect(updated.drawing.portalVisible).toBe(true);

    // Viewer & regularMember can list and get org-visible project drawings (with canManage = false)
    const listed = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(viewer, 'projects.drawing.list', {
        projectId,
        discipline: 'architectural',
        search: 'ARC-101',
      }),
    );
    expect(listed.items).toHaveLength(1);
    expect(listed.canManage).toBe(false);
    expect(listed.summary.activeDrawings).toBe(1);
    expect(listed.summary.portalVisibleCount).toBe(1);

    const detail = zProjectDrawingDetail.parse(
      await query<ProjectDrawingDetail>(regularMember, 'projects.drawing.get', {
        projectId,
        drawingId: created.drawing.id,
      }),
    );
    expect(detail.canManage).toBe(false);
    expect(detail.revisions).toEqual([]);

    // Cross-org and private project reads return 404
    const privDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId: privateProjectId,
        drawingNumber: 'STR-901',
        title: 'Ket cau rieng tu',
        discipline: 'structural',
      }),
    ).drawing;
    await expectErrorCode(
      query(regularMember, 'projects.drawing.get', {
        projectId: privateProjectId,
        drawingId: privDrawing.id,
      }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOrgOwner, 'projects.drawing.get', { projectId, drawingId: created.drawing.id }, otherOrgId),
      'PROJECT_NOT_FOUND',
    );

    // Archive sets status = 'archived' and forces portalVisible = false; further update refused
    const archived = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.archive', {
        projectId: privateProjectId,
        drawingId: privDrawing.id,
      }),
    );
    expect(archived.drawing.status).toBe('archived');
    expect(archived.drawing.portalVisible).toBe(false);
    await expectErrorCode(
      exec(owner, 'projects.drawing.update', {
        projectId: privateProjectId,
        drawingId: privDrawing.id,
        title: 'Sua ban ve luu tru',
      }),
      'PROJECT_DRAWING_ARCHIVED',
    );

    // Delete drawing without immutable revisions succeeds
    const deleted = zProjectDrawingDeleteResult.parse(
      await exec<ProjectDrawingDeleteResult>(owner, 'projects.drawing.delete', {
        projectId: privateProjectId,
        drawingId: privDrawing.id,
      }),
    );
    expect(deleted.deleted).toBe(true);
  });

  it('handles HTTP revision upload (PDF/PNG/JPEG/WebP), EXIF strip, magic-byte rejection, blob rollback, atomic IFC approval/supersede, and immutability', async () => {
    const drawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'MEP-201',
        title: 'So do cap thoat nuoc tang 1',
        discipline: 'mep',
        sheetSize: 'A2',
        scaleLabel: '1:100',
        portalVisible: true,
      }),
    ).drawing;

    // Non-manager upload blocked with 403 before storing any blob
    const blobCountBefore = store.blobs.size;
    const forbiddenUp = await uploadRevision(regularMember, projectId, drawing.id, PDF_BYTES_R1, 'mep.pdf', {
      revisionCode: 'R0',
      declaredType: 'application/pdf',
    });
    expect(forbiddenUp.status).toBe(403);
    expect(store.blobs.size).toBe(blobCountBefore);

    // Spoofed SVG/HTML disguised as PDF rejected with 415 and zero orphan blobs
    for (const [badBytes, badName] of [
      [SVG_BYTES, 'fake.pdf'],
      [HTML_BYTES, 'evil.png'],
    ] as const) {
      const badUp = await uploadRevision(owner, projectId, drawing.id, badBytes, badName, {
        revisionCode: 'R0',
        declaredType: 'application/pdf',
      });
      expect(badUp.status).toBe(415);
      expect(store.blobs.size).toBe(blobCountBefore);
    }

    // Upload valid PDF revision R1 (preserved byte-for-byte intact)
    const upPdf = await uploadRevision(owner, projectId, drawing.id, PDF_BYTES_R1, 'mep-r1.pdf', {
      revisionCode: 'R1',
      status: 'in_review',
      changeSummary: 'Phat hanh lan dau',
      reviewNote: 'INTERNAL-REVIEW-SECRET-111',
      declaredType: 'application/pdf',
    });
    expect(upPdf.status).toBe(201);
    const revR1 = upPdf.body!.revision!;
    expect(revR1.revisionCode).toBe('R1');
    expect(revR1.status).toBe('in_review');
    expect(revR1.mimeType).toBe('application/pdf');
    expect(revR1.byteSize).toBe(PDF_BYTES_R1.byteLength);
    expect(revR1.sha256).toBe(sha256Hex(PDF_BYTES_R1));
    // Never leaks raw storageKey in HTTP/DTO payload
    expect('storageKey' in (revR1 as unknown as Record<string, unknown>)).toBe(false);

    // Duplicate case-insensitive revisionCode ('r1') fails 409 AND rolls back the uploaded blob!
    const blobsAfterR1 = store.blobs.size;
    const dupUp = await uploadRevision(owner, projectId, drawing.id, PDF_BYTES_R2, 'mep-dup.pdf', {
      revisionCode: 'r1',
      declaredType: 'application/pdf',
    });
    expect(dupUp.status).toBe(409);
    expect(dupUp.body?.code).toBe('PROJECT_DRAWING_REVISION_CODE_TAKEN');
    expect(store.blobs.size).toBe(blobsAfterR1);

    // Upload JPEG with EXIF/comment secret -> stripped cleanly, downloaded bytes lack secret
    const upJpeg = await uploadRevision(owner, projectId, drawing.id, JPEG_WITH_GPS_COMMENT, 'detail.jpg', {
      revisionCode: 'R1-IMG',
      status: 'draft',
      declaredType: 'image/jpeg',
    });
    expect(upJpeg.status).toBe(201);
    const revJpeg = upJpeg.body!.revision!;
    expect(revJpeg.mimeType).toBe('image/jpeg');

    const dlJpeg = await app.request(`/api/projects/drawings/revisions/${revJpeg.id}`, {
      method: 'GET',
      headers: await authHeaders(viewer),
    });
    expect(dlJpeg.status).toBe(200);
    expect(dlJpeg.headers.get('content-type')).toBe('image/jpeg');
    expect(dlJpeg.headers.get('content-disposition')).toContain('attachment');
    expect(dlJpeg.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(dlJpeg.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlJpeg.headers.get('cache-control')).toBe('private, no-store');
    expect(dlJpeg.headers.get('referrer-policy')).toBe('no-referrer');
    expect(dlJpeg.headers.get('x-robots-tag')).toBe('noindex');
    const dlJpegBytes = new Uint8Array(await dlJpeg.arrayBuffer());
    expect(containsAscii(dlJpegBytes, 'SECRET-EXIF-GPS')).toBe(false);
    expect(sha256Hex(dlJpegBytes)).toBe(revJpeg.sha256);

    // Upload PNG and WebP revisions as drafts, then delete them cleanly
    const upPng = await uploadRevision(owner, projectId, drawing.id, PNG_BYTES, 'plan.png', {
      revisionCode: 'R1-PNG',
      status: 'draft',
      declaredType: 'image/png',
    });
    expect(upPng.status).toBe(201);
    const upWebp = await uploadRevision(owner, projectId, drawing.id, WEBP_BYTES, 'plan.webp', {
      revisionCode: 'R1-WEBP',
      status: 'draft',
      declaredType: 'image/webp',
    });
    expect(upWebp.status).toBe(201);

    // Delete draft revisions succeeds and queues blob cleanup
    for (const draftId of [revJpeg.id, upPng.body!.revision!.id, upWebp.body!.revision!.id]) {
      const delRes = zProjectDrawingRevisionDeleteResult.parse(
        await exec<ProjectDrawingRevisionDeleteResult>(owner, 'projects.drawing_revision.delete', {
          projectId,
          drawingId: drawing.id,
          revisionId: draftId,
        }),
      );
      expect(delRes.deleted).toBe(true);
    }

    // Download authenticated PDF revision R1 returns exact original bytes
    const dlPdf = await app.request(`/api/projects/drawings/revisions/${revR1.id}`, {
      method: 'GET',
      headers: await authHeaders(regularMember),
    });
    expect(dlPdf.status).toBe(200);
    expect(dlPdf.headers.get('content-type')).toBe('application/pdf');
    expect(new Uint8Array(await dlPdf.arrayBuffer())).toEqual(PDF_BYTES_R1);

    // Cross-org authenticated download returns 404
    const crossOrgDl = await app.request(`/api/projects/drawings/revisions/${revR1.id}`, {
      method: 'GET',
      headers: await authHeaders(otherOrgOwner, otherOrgSlug),
    });
    expect(crossOrgDl.status).toBe(404);

    // Approve R1 as IFC
    const approve1 = zProjectDrawingRevisionMutateResult.parse(
      await exec<ProjectDrawingRevisionMutateResult>(projectOwnerMember, 'projects.drawing_revision.approve_ifc', {
        projectId,
        drawingId: drawing.id,
        revisionId: revR1.id,
        reviewNote: 'IFC-APPROVED-NOTE-R1',
      }),
    );
    expect(approve1.revision.status).toBe('approved_ifc');
    expect(approve1.revision.isCurrent).toBe(true);
    expect(approve1.revision.approvedBy).toBe(projectOwnerMember.id);
    expect(approve1.revision.approvedAt).not.toBeNull();

    // Deleting an approved_ifc revision is refused (409 PROJECT_DRAWING_REVISION_IMMUTABLE)
    await expectErrorCode(
      exec(owner, 'projects.drawing_revision.delete', {
        projectId,
        drawingId: drawing.id,
        revisionId: revR1.id,
      }),
      'PROJECT_DRAWING_REVISION_IMMUTABLE',
    );

    // Deleting a drawing that has approved_ifc/superseded revisions is refused (409 PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS)
    await expectErrorCode(
      exec(owner, 'projects.drawing.delete', {
        projectId,
        drawingId: drawing.id,
      }),
      'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS',
    );

    // Upload R2 and approve_ifc -> atomically supersedes R1 and makes R2 current
    const upR2 = await uploadRevision(owner, projectId, drawing.id, PDF_BYTES_R2, 'mep-r2-ifc.pdf', {
      revisionCode: 'R2',
      status: 'in_review',
      changeSummary: 'Cap nhat ong thong gio',
      reviewNote: 'INTERNAL-NOTE-NEVER-PORTAL-222',
      declaredType: 'application/pdf',
    });
    expect(upR2.status).toBe(201);
    const revR2 = upR2.body!.revision!;

    const approve2 = zProjectDrawingRevisionMutateResult.parse(
      await exec<ProjectDrawingRevisionMutateResult>(adminUser, 'projects.drawing_revision.approve_ifc', {
        projectId,
        drawingId: drawing.id,
        revisionId: revR2.id,
      }),
    );
    expect(approve2.revision.status).toBe('approved_ifc');
    expect(approve2.revision.isCurrent).toBe(true);

    const revList = zProjectDrawingRevisionListResult.parse(
      await query<ProjectDrawingRevisionListResult>(owner, 'projects.drawing_revision.list', {
        projectId,
        drawingId: drawing.id,
      }),
    );
    const r1After = revList.items.find((r) => r.id === revR1.id)!;
    const r2After = revList.items.find((r) => r.id === revR2.id)!;
    expect(r1After.status).toBe('superseded');
    expect(r1After.isCurrent).toBe(false);
    expect(r1After.supersededAt).not.toBeNull();
    expect(r2After.status).toBe('approved_ifc');
    expect(r2After.isCurrent).toBe(true);

    // Superseding an already-superseded revision fails 409
    await expectErrorCode(
      exec(owner, 'projects.drawing_revision.supersede', {
        projectId,
        drawingId: drawing.id,
        revisionId: revR1.id,
      }),
      'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED',
    );
  });

  it('enforces latest-only Client Portal exposure and safe portal download with zero leaks and OTP enforcement', async () => {
    // 1. Active portal_visible drawing with superseded R1, current approved_ifc R2, and newer draft R3
    const pubDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'INT-301',
        title: 'Noi that phong khach',
        discipline: 'interior',
        sheetSize: 'A1',
        scaleLabel: '1:25',
        portalVisible: true,
      }),
    ).drawing;
    const pubR1 = (
      await uploadRevision(owner, projectId, pubDrawing.id, PDF_BYTES_R1, 'int-r1.pdf', {
        revisionCode: 'R1',
        declaredType: 'application/pdf',
        reviewNote: 'SECRET-NOTE-R1',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: pubDrawing.id,
      revisionId: pubR1.id,
    });
    const pubR2 = (
      await uploadRevision(owner, projectId, pubDrawing.id, PDF_BYTES_R2, 'int-r2-ifc.pdf', {
        revisionCode: 'R2',
        changeSummary: 'Chot vat lieu go oc cho',
        reviewNote: 'TOP-SECRET-INTERNAL-NOTE-PORTAL-CHECK',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: pubDrawing.id,
      revisionId: pubR2.id,
    });
    const pubR3Draft = (
      await uploadRevision(owner, projectId, pubDrawing.id, PNG_BYTES, 'int-r3-draft.png', {
        revisionCode: 'R3-DRAFT',
        status: 'draft',
        reviewNote: 'SECRET-DRAFT-R3',
        declaredType: 'image/png',
      })
    ).body!.revision!;

    // 2. Hidden (portal_visible = false) drawing with approved_ifc
    const hiddenDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'INT-HIDDEN',
        title: 'Ban ve noi bo bi an',
        discipline: 'interior',
        portalVisible: false,
      }),
    ).drawing;
    const hiddenIfc = (
      await uploadRevision(owner, projectId, hiddenDrawing.id, PDF_BYTES_R1, 'hidden-ifc.pdf', {
        revisionCode: 'R1',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: hiddenDrawing.id,
      revisionId: hiddenIfc.id,
    });

    // 3. Archived drawing that had approved_ifc before archival
    const archDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'INT-ARCHIVED',
        title: 'Ban ve da luu tru',
        discipline: 'interior',
        portalVisible: true,
      }),
    ).drawing;
    const archIfc = (
      await uploadRevision(owner, projectId, archDrawing.id, PDF_BYTES_R1, 'arch-ifc.pdf', {
        revisionCode: 'R1',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: archDrawing.id,
      revisionId: archIfc.id,
    });
    await exec(owner, 'projects.drawing.archive', { projectId, drawingId: archDrawing.id });

    // 4. Sibling-project active portal_visible IFC drawing
    const sibDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId: siblingProjectId,
        drawingNumber: 'SIB-401',
        title: 'Ban ve du an khac',
        discipline: 'architectural',
        portalVisible: true,
      }),
    ).drawing;
    const sibIfc = (
      await uploadRevision(owner, siblingProjectId, sibDrawing.id, PDF_BYTES_R1, 'sib-ifc.pdf', {
        revisionCode: 'R1',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId: siblingProjectId,
      drawingId: sibDrawing.id,
      revisionId: sibIfc.id,
    });

    // 5. Cross-org active portal_visible IFC drawing
    const otherDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(
        otherOrgOwner,
        'projects.drawing.create',
        {
          projectId: otherOrgProjectId,
          drawingNumber: 'OTH-501',
          title: 'Ban ve cong ty khac',
          discipline: 'architectural',
          portalVisible: true,
        },
        otherOrgId,
      ),
    ).drawing;
    const otherIfc = (
      await uploadRevision(otherOrgOwner, otherOrgProjectId, otherDrawing.id, PDF_BYTES_R1, 'other-ifc.pdf', {
        revisionCode: 'R1',
        declaredType: 'application/pdf',
        slug: otherOrgSlug,
      })
    ).body!.revision!;
    await exec(
      otherOrgOwner,
      'projects.drawing_revision.approve_ifc',
      {
        projectId: otherOrgProjectId,
        drawingId: otherDrawing.id,
        revisionId: otherIfc.id,
      },
      otherOrgId,
    );

    // Open portal link (no OTP)
    const openToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Cong khach hang Ban ve',
      tokenHash: tokenSha256(openToken),
      expiresInDays: 30,
      allowClientFeedback: true,
    });

    const view = await portalView(rt, { token: openToken });
    expect(view).not.toBeNull();
    expect(view!.requiresEmailOtp).toBe(false);
    if (view!.requiresEmailOtp === false) {
      const drawings = view!.drawings ?? [];
      const int301 = drawings.find((d) => d.id === pubDrawing.id);
      expect(int301).toBeDefined();
      expect(int301!.currentRevision.id).toBe(pubR2.id);
      expect(int301!.currentRevision.revisionCode).toBe('R2');
      expect(int301!.currentRevision.changeSummary).toBe('Chot vat lieu go oc cho');

      // Hidden, archived, sibling, and cross-org drawings MUST NOT appear
      const ids = drawings.map((d) => d.id);
      expect(ids).not.toContain(hiddenDrawing.id);
      expect(ids).not.toContain(archDrawing.id);
      expect(ids).not.toContain(sibDrawing.id);
      expect(ids).not.toContain(otherDrawing.id);

      // Zero leaks of review notes, draft codes, superseded IDs, or storage keys
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('TOP-SECRET-INTERNAL-NOTE-PORTAL-CHECK');
      expect(serialized).not.toContain('SECRET-NOTE-R1');
      expect(serialized).not.toContain('SECRET-DRAFT-R3');
      expect(serialized).not.toContain('R3-DRAFT');
      expect(serialized).not.toContain(pubR1.id);
      expect(serialized).not.toContain(pubR3Draft.id);
      expect(serialized).not.toContain('storageKey');
      expect(serialized).not.toContain('storage_key');
      expect(serialized).not.toContain('reviewNote');
      expect(serialized).not.toContain('review_note');
    }

    // Happy-path portal download for the active current approved_ifc revision.
    // Exhaustive authorization denials (superseded, draft, in_review, hidden, archived, sibling,
    // cross-org, revoked/expired links, kind mismatch, unentitled org, and OTP 401/200 gate)
    // live in apps/kernel/test/invariant/projects-drawing-portal-download.db.test.ts.
    const okDl = await app.request('/api/projects/portal/deliverable/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: openToken, drawingRevisionId: pubR2.id }),
    });
    expect(okDl.status).toBe(200);
    expect(okDl.headers.get('content-type')).toBe('application/pdf');
    expect(okDl.headers.get('content-disposition')).toContain('attachment');
    expect(okDl.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(okDl.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okDl.headers.get('cache-control')).toBe('no-store');
    expect(okDl.headers.get('referrer-policy')).toBe('no-referrer');
    expect(okDl.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(new Uint8Array(await okDl.arrayBuffer())).toEqual(PDF_BYTES_R2);
  });

  it('rejects invalid drawingNumber and revisionCode with 422 VALIDATION and filters IFC server-side above 200 active drawings (#13099)', async () => {
    const hasIfcProjId = (
      await exec<{ projectId: string }>(
        otherOrgOwner,
        'projects.project.create',
        { name: 'Du an Quy mo lon IFC', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;

    const missingIfcProjId = (
      await exec<{ projectId: string }>(
        otherOrgOwner,
        'projects.project.create',
        { name: 'Du an Quy mo lon Thieu IFC', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;

    const validDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(
        otherOrgOwner,
        'projects.drawing.create',
        {
          projectId: hasIfcProjId,
          drawingNumber: 'Z-206',
          title: 'Active drawing past 200 with IFC',
          discipline: 'architectural',
        },
        otherOrgId,
      ),
    ).drawing;

    // Invalid/space-containing/non-ASCII drawingNumber on create & update returns 422 (never 500)
    for (const badCode of ['ARC 101', 'Bản-vẽ-1', '_ARC-101']) {
      await expect(
        exec(
          otherOrgOwner,
          'projects.drawing.create',
          {
            projectId: hasIfcProjId,
            drawingNumber: badCode,
            title: 'Invalid code drawing',
          },
          otherOrgId,
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

      await expect(
        exec(
          otherOrgOwner,
          'projects.drawing.update',
          {
            projectId: hasIfcProjId,
            drawingId: validDrawing.id,
            drawingNumber: badCode,
          },
          otherOrgId,
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    }

    // Invalid revisionCode on direct command & HTTP multipart upload returns 422 with zero orphan blobs
    const blobCountBefore = store.blobs.size;
    for (const badRevCode of ['Rev 1', 'Phiên-bản-1', '_R1']) {
      const badRevId = randomUUID();
      await expect(
        exec(
          otherOrgOwner,
          'projects.drawing_revision.create',
          {
            projectId: hasIfcProjId,
            drawingId: validDrawing.id,
            revisionId: badRevId,
            revisionCode: badRevCode,
            status: 'draft',
            storageKey: `projects/${otherOrgId}/${badRevId}`,
            filename: 'bad.pdf',
            mimeType: 'application/pdf',
            byteSize: 1024,
            sha256: 'a'.repeat(64),
          },
          otherOrgId,
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

      const badUp = await uploadRevision(
        otherOrgOwner,
        hasIfcProjId,
        validDrawing.id,
        PDF_BYTES_R1,
        'bad.pdf',
        { revisionCode: badRevCode, declaredType: 'application/pdf', slug: otherOrgSlug },
      );
      expect(badUp.status).toBe(422);
      expect(badUp.body?.code).toBe('VALIDATION');
      expect(store.blobs.size).toBe(blobCountBefore);
    }

    // Give Z-206 a current approved_ifc revision and seed 205 active drawings sorting before it (A-001..A-205),
    // plus one archived drawing with IFC (Z-207) and one archived drawing without IFC (Z-208).
    const z206Rev = (
      await uploadRevision(
        otherOrgOwner,
        hasIfcProjId,
        validDrawing.id,
        PDF_BYTES_R1,
        'z206.pdf',
        { revisionCode: 'R1', declaredType: 'application/pdf', slug: otherOrgSlug },
      )
    ).body!.revision!;
    await exec(
      otherOrgOwner,
      'projects.drawing_revision.approve_ifc',
      {
        projectId: hasIfcProjId,
        drawingId: validDrawing.id,
        revisionId: z206Rev.id,
      },
      otherOrgId,
    );

    const archivedIfcDrawingId = randomUUID();
    const archivedIfcRevId = randomUUID();
    const missingPastCapId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         SELECT
           $1::uuid,
           pg_catalog.gen_random_uuid(),
           $2::uuid,
           'A-' || pg_catalog.lpad(g::text, 3, '0'),
           'Drawing ' || g::text,
           'architectural',
           'active',
           false,
           $3::uuid
         FROM pg_catalog.generate_series(1, 205) AS g`,
        [otherOrgId, hasIfcProjId, otherOrgOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'Z-207', 'Archived with IFC', 'architectural', 'archived', false, $4::uuid),
           ($1::uuid, pg_catalog.gen_random_uuid(), $3::uuid, 'Z-208', 'Archived without IFC', 'architectural', 'archived', false, $4::uuid)`,
        [otherOrgId, archivedIfcDrawingId, hasIfcProjId, otherOrgOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, created_by)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'R1', 'approved_ifc', true,
            $5::text, 'z207.pdf', 'application/pdf', 1024, $6::text,
            $7::uuid, pg_catalog.now(), $7::uuid)`,
        [
          otherOrgId,
          archivedIfcRevId,
          hasIfcProjId,
          archivedIfcDrawingId,
          `projects/${otherOrgId}/${archivedIfcRevId}`,
          'a'.repeat(64),
          otherOrgOwner.id,
        ],
      );

      // Second scale project: 205 active drawings with IFC (M-001..M-205) + 1 active drawing past 200 without IFC (Z-206)
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         SELECT
           $1::uuid,
           pg_catalog.gen_random_uuid(),
           $2::uuid,
           'M-' || pg_catalog.lpad(g::text, 3, '0'),
           'IFC Drawing ' || g::text,
           'structural',
           'active',
           false,
           $3::uuid
         FROM pg_catalog.generate_series(1, 205) AS g`,
        [otherOrgId, missingIfcProjId, otherOrgOwner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_drawings
           (org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'Z-206', 'Active missing IFC past 200', 'structural', 'active', false, $4::uuid)`,
        [otherOrgId, missingPastCapId, missingIfcProjId, otherOrgOwner.id],
      );
      await c.query(
        `WITH rev AS (
           SELECT
             d.org_id,
             pg_catalog.gen_random_uuid() AS rev_id,
             d.project_id,
             d.id AS drawing_id
           FROM ludy_projects.project_drawings d
           WHERE d.org_id = $1::uuid
             AND d.project_id = $2::uuid
             AND d.drawing_number <> 'Z-206'
         )
         INSERT INTO ludy_projects.project_drawing_revisions
           (org_id, id, project_id, drawing_id, revision_code, status, is_current,
            storage_key, filename, mime_type, byte_size, sha256,
            approved_by, approved_at, created_by)
         SELECT
           org_id,
           rev_id,
           project_id,
           drawing_id,
           'R1',
           'approved_ifc',
           true,
           'projects/' || org_id::text || '/' || rev_id::text,
           'sheet.pdf',
           'application/pdf',
           1024,
           $3::text,
           $4::uuid,
           pg_catalog.now(),
           $4::uuid
         FROM rev`,
        [otherOrgId, missingIfcProjId, 'a'.repeat(64), otherOrgOwner.id],
      );
    });

    // Server-side has_ifc filter finds Z-206 past the 200-item limit
    const activeHasIfc = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(
        otherOrgOwner,
        'projects.drawing.list',
        {
          projectId: hasIfcProjId,
          status: 'active',
          ifcFilter: 'has_ifc',
          limit: 200,
        },
        otherOrgId,
      ),
    );
    expect(activeHasIfc.items.map((d) => d.drawingNumber)).toEqual(['Z-206']);
    expect(activeHasIfc.summary.activeDrawings).toBe(206);
    expect(activeHasIfc.summary.withCurrentIfc).toBe(1);

    // Without status filter, has_ifc includes archived drawings that have current IFC (matching matchesDrawingIfcFilter)
    const allHasIfc = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(
        otherOrgOwner,
        'projects.drawing.list',
        {
          projectId: hasIfcProjId,
          ifcFilter: 'has_ifc',
          limit: 200,
        },
        otherOrgId,
      ),
    );
    expect(allHasIfc.items.map((d) => d.drawingNumber)).toEqual(['Z-206', 'Z-207']);

    // Archived drawings without IFC are excluded from missing_ifc
    const archivedMissingIfc = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(
        otherOrgOwner,
        'projects.drawing.list',
        {
          projectId: hasIfcProjId,
          status: 'archived',
          ifcFilter: 'missing_ifc',
          limit: 200,
        },
        otherOrgId,
      ),
    );
    expect(archivedMissingIfc.items).toEqual([]);

    // Server-side missing_ifc filter finds Z-206 past the 200-item limit
    const activeMissingIfc = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(
        otherOrgOwner,
        'projects.drawing.list',
        {
          projectId: missingIfcProjId,
          status: 'active',
          ifcFilter: 'missing_ifc',
          limit: 200,
        },
        otherOrgId,
      ),
    );
    expect(activeMissingIfc.items.map((d) => d.drawingNumber)).toEqual(['Z-206']);
    expect(activeMissingIfc.summary.activeDrawings).toBe(206);
    expect(activeMissingIfc.summary.withCurrentIfc).toBe(205);
    expect(activeMissingIfc.summary.missingIfc).toBe(1);

    // Unfiltered list still caps at 200 and omits Z-206
    const unfiltered = zProjectDrawingListResult.parse(
      await query<ProjectDrawingListResult>(
        otherOrgOwner,
        'projects.drawing.list',
        {
          projectId: missingIfcProjId,
          ifcFilter: 'all',
          limit: 200,
        },
        otherOrgId,
      ),
    );
    expect(unfiltered.items).toHaveLength(200);
    expect(unfiltered.items.some((d) => d.drawingNumber === 'Z-206')).toBe(false);
  });

  it('matches current approved_ifc and latest revision codes in projectDrawingList search (#13152)', async () => {
    const d = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'SRCH-13152',
        title: 'Search Parity Plan',
        discipline: 'architectural',
      }),
    ).drawing;

    const rOld = (
      await uploadRevision(owner, projectId, d.id, PDF_BYTES_R1, 'srch-old.pdf', {
        revisionCode: 'REV-OLDSUP-13152',
        status: 'in_review',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: d.id,
      revisionId: rOld.id,
    });

    const rIfc = (
      await uploadRevision(owner, projectId, d.id, PDF_BYTES_R2, 'srch-ifc.pdf', {
        revisionCode: 'REV-IFCCUR-13152',
        status: 'in_review',
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: d.id,
      revisionId: rIfc.id,
    });

    await uploadRevision(owner, projectId, d.id, PNG_BYTES, 'srch-latest.png', {
      revisionCode: 'REV-LATEST-13152',
      status: 'draft',
      declaredType: 'image/png',
    });

    const byIfc = await query<ProjectDrawingListResult>(owner, 'projects.drawing.list', {
      projectId,
      search: 'ifccur-13152',
    });
    expect(byIfc.items.map((x) => x.id)).toContain(d.id);

    const byLatest = await query<ProjectDrawingListResult>(owner, 'projects.drawing.list', {
      projectId,
      search: 'LATEST-13152',
    });
    expect(byLatest.items.map((x) => x.id)).toContain(d.id);

    // Superseded non-current, non-latest revision code stays excluded to match mobile filterDrawings()
    const byOldSup = await query<ProjectDrawingListResult>(owner, 'projects.drawing.list', {
      projectId,
      search: 'OLDSUP-13152',
    });
    expect(byOldSup.items.map((x) => x.id)).not.toContain(d.id);
  });

  it('reconciles EXIF-stripped photo upload via clientUploadToken even after mid-flight approval, reviewNote edit, or drawing archive (#13152)', async () => {
    const d = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'IDEM-13152',
        title: 'Upload Token Reconcile Sheet',
        discipline: 'structural',
      }),
    ).drawing;

    const uploadToken = randomUUID();
    const first = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        status: 'draft',
        changeSummary: 'Initial field photo',
        reviewNote: '',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(first.status).toBe(201);
    expect(first.headers.get('x-drawing-upload-token-supported')).toBe('1');
    const createdRev = first.body!.revision!;
    expect(createdRev.revisionCode).toBe('REV-T1');
    const storedBlobCountBefore = store.blobs.size;

    // Another manager approves the revision and edits reviewNote before the client retries
    await exec(adminUser, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: d.id,
      revisionId: createdRev.id,
      reviewNote: 'Approved by PM before retry',
    });

    // Retry with same clientUploadToken returns 200 OK with the approved revision and no extra blob
    const replay = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        status: 'draft',
        changeSummary: 'Initial field photo',
        reviewNote: '',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-drawing-upload-token-supported')).toBe('1');
    expect(replay.body!.revision!.id).toBe(createdRev.id);
    expect(replay.body!.revision!.status).toBe('approved_ifc');
    expect(replay.body!.revision!.reviewNote).toBe('Approved by PM before retry');
    expect(store.blobs.size).toBe(storedBlobCountBefore);

    // Mismatched header vs form revisionCode or clientUploadToken is rejected (even when header matches DB)
    const headerFormCodeMismatch = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T2',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(headerFormCodeMismatch.status).toBe(422);

    const headerFormTokenMismatch = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        declaredType: 'image/jpeg',
        clientUploadToken: randomUUID(),
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(headerFormTokenMismatch.status).toBe(422);

    // Different manager cannot replay owner's upload token
    const foreignReplay = await uploadRevision(
      adminUser,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(foreignReplay.status).toBe(409);

    // Reusing the same token for a different revisionCode is rejected
    const mismatchReplay = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T2',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T2',
        },
      },
    );
    expect(mismatchReplay.status).toBe(422);

    // Malformed token is rejected
    const badToken = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T3',
        declaredType: 'image/jpeg',
        extraHeaders: { 'x-drawing-upload-token': 'not-a-uuid' },
      },
    );
    expect(badToken.status).toBe(422);

    // Even if the drawing is archived after upload commit, both header and form-only replays reconcile cleanly
    await exec(owner, 'projects.drawing.archive', {
      projectId,
      drawingId: d.id,
      status: 'archived',
    });
    const archivedReplay = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        declaredType: 'image/jpeg',
        extraHeaders: {
          'x-drawing-upload-token': uploadToken,
          'x-drawing-revision-code': 'REV-T1',
        },
      },
    );
    expect(archivedReplay.status).toBe(200);
    expect(archivedReplay.body!.revision!.id).toBe(createdRev.id);

    const archivedFormOnlyReplay = await uploadRevision(
      owner,
      projectId,
      d.id,
      JPEG_WITH_GPS_COMMENT,
      'site-photo.jpg',
      {
        revisionCode: 'REV-T1',
        declaredType: 'image/jpeg',
        clientUploadToken: uploadToken,
      },
    );
    expect(archivedFormOnlyReplay.status).toBe(200);
    expect(archivedFormOnlyReplay.body!.revision!.id).toBe(createdRev.id);

    // Immutability trigger rejects changing client_upload_token on approved_ifc revision
    await admin(async (c) => {
      await expect(
        c.query(
          `UPDATE ludy_projects.project_drawing_revisions
              SET status = 'superseded', is_current = false, superseded_at = now(), client_upload_token = $3
            WHERE org_id = $1 AND id = $2`,
          [orgId, createdRev.id, randomUUID()],
        ),
      ).rejects.toThrow(/PROJECT_DRAWING_REVISION_IMMUTABLE/);
    });
  });

  it('redacts mutable PII in PDPL erasure without failing on immutable IFC/superseded revisions and cleans up all rows and blobs on org_purge', async () => {
    const pdplEmail = 'ky-su-hoang-nam@example.test';
    const pdplDrawing = zProjectDrawingMutateResult.parse(
      await exec<ProjectDrawingMutateResult>(owner, 'projects.drawing.create', {
        projectId,
        drawingNumber: 'PDPL-901',
        title: `Ban ve lien he ${pdplEmail}`,
        description: `Phu trach ${pdplEmail}`,
        discipline: 'architectural',
      }),
    ).drawing;

    // One draft revision (mutable -> redacted) and one approved_ifc revision (immutable -> skipped safely)
    const draftRev = (
      await uploadRevision(owner, projectId, pdplDrawing.id, PDF_BYTES_R1, `ban ve ${pdplEmail} r1.pdf`, {
        revisionCode: 'R1-DRAFT',
        status: 'draft',
        changeSummary: `Sua boi ${pdplEmail}`,
        reviewNote: `Ghi chu ${pdplEmail}`,
        declaredType: 'application/pdf',
      })
    ).body!.revision!;

    const ifcRev = (
      await uploadRevision(owner, projectId, pdplDrawing.id, PDF_BYTES_R2, `ifc ${pdplEmail} r2.pdf`, {
        revisionCode: 'R2-IFC',
        status: 'in_review',
        changeSummary: `IFC ${pdplEmail}`,
        reviewNote: `Duyet ${pdplEmail}`,
        declaredType: 'application/pdf',
      })
    ).body!.revision!;
    await exec(owner, 'projects.drawing_revision.approve_ifc', {
      projectId,
      drawingId: pdplDrawing.id,
      revisionId: ifcRev.id,
    });

    // PDPL erasure succeeds cleanly without tripping project_drawing_revisions_immutable
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await admin(async (c) => {
      const d = await c.query<{ title: string; description: string }>(
        'SELECT title, description FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2',
        [orgId, pdplDrawing.id],
      );
      const rDraft = await c.query<{ filename: string; change_summary: string; review_note: string }>(
        'SELECT filename, change_summary, review_note FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2',
        [orgId, draftRev.id],
      );
      const rIfc = await c.query<{ filename: string; change_summary: string; review_note: string }>(
        'SELECT filename, change_summary, review_note FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2',
        [orgId, ifcRev.id],
      );
      return { d: d.rows[0]!, rDraft: rDraft.rows[0]!, rIfc: rIfc.rows[0]! };
    });
    expect(afterErase.d.title).not.toContain(pdplEmail);
    expect(afterErase.d.description).not.toContain(pdplEmail);
    expect(afterErase.rDraft.filename).not.toContain(pdplEmail);
    expect(afterErase.rDraft.change_summary).not.toContain(pdplEmail);
    expect(afterErase.rDraft.review_note).not.toContain(pdplEmail);
    // Immutable approved_ifc revision remains intact until org_purge
    expect(afterErase.rIfc.filename).toContain(pdplEmail);
    expect(afterErase.rIfc.change_summary).toContain(pdplEmail);

    // Record storage keys belonging to orgId before org_purge
    const orgBlobKeys = await admin(async (c) => {
      const r = await c.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_projects.project_drawing_revisions WHERE org_id = $1',
        [orgId],
      );
      return r.rows.map((x) => x.storage_key);
    });
    expect(orgBlobKeys.length).toBeGreaterThanOrEqual(4);
    for (const k of orgBlobKeys) {
      expect(store.blobs.has(k)).toBe(true);
    }

    // Offboard & purge org -> removes all project_drawings, project_drawing_revisions (including approved_ifc/superseded), and blobs
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');

      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', owner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            orgId,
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
      ref: orgId,
      reason: 'Wave 44B S1 org_purge integration check',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const d = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_drawings WHERE org_id = $1',
        [orgId],
      );
      const r = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_projects.project_drawing_revisions WHERE org_id = $1',
        [orgId],
      );
      return { drawings: Number(d.rows[0]!.n), revisions: Number(r.rows[0]!.n) };
    });
    expect(remaining).toEqual({ drawings: 0, revisions: 0 });
    for (const k of orgBlobKeys) {
      expect(store.blobs.has(k)).toBe(false);
    }
  });
});
