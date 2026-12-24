// SPDX-License-Identifier: AGPL-3.0-only
// Wave 39B Slice 1 (#12328): Comprehensive PG17 + HTTP Edge DB integration tests for:
//   1. Daily Site Log CRUD, per-date uniqueness, summary metrics, publish/unpublish lifecycle, and RBAC
//   2. Isolated photo upload/download (PNG/JPEG/WebP magic-byte allowlist, SVG/HTML/PDF rejection
//      with zero orphan blobs, 10 MiB cap, 20-photo cap, canonical filename extension rewrite, attachment CSP/nosniff headers)
//   3. Private project visibility isolation and cross-org RLS denial
//   4. Client Portal Site Log Progress Feed: portal_link_open_v2 sanitization (excluding blockers, safetyNotes,
//      storageKey, sha256, staff IDs, drafts, and hidden photos) and POST /api/projects/portal/site-log/photo
//      (POST-only, header/body token, OTP 401 gate, uniform opaque 404 on hidden/draft/revoked/app-off/unentitled)
//   5. PDPL erasure across all 7 free-text columns, offboarding export snapshot, and ludy_kernel.org_purge blob/row cleanup.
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
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_SITE_LOG_PHOTO_MAX_BYTES,
  PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG,
  zProjectSiteLogDeleteResult,
  zProjectSiteLogDetail,
  zProjectSiteLogListResult,
  zProjectSiteLogMutateResult,
  zProjectSiteLogPhotoDeleteResult,
  zProjectSiteLogPhotoMutateResult,
  zProjectSiteLogPhotoUploadResult,
  type ProjectPortalLinkMutateResult,
  type ProjectSiteLogDeleteResult,
  type ProjectSiteLogDetail,
  type ProjectSiteLogListResult,
  type ProjectSiteLogMutateResult,
  type ProjectSiteLogPhotoDeleteResult,
  type ProjectSiteLogPhotoMutateResult,
  type ProjectSiteLogPhotoUploadResult,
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
import { readJpegExifOrientation } from '../src/image-metadata-strip.ts';
import { imageSize } from '../src/media-probe.ts';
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
const SECRET = 'test-only-jwt-secret-wave39b-s1-daily-site-logs-0123456789abcdef';
const ISSUER = 'https://issuer.wave39b.test';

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

function buildValidPng(extraChunks: Uint8Array[] = []): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, 16, false);
  view.setUint32(4, 8, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return concatBytes(
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    buildPngChunk('IHDR', ihdr),
    ...extraChunks,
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
const JPEG_BYTES = buildValidJpeg();
const WEBP_BYTES = buildValidWebp([buildRiffChunk('VP8 ', VALID_VP8_PAYLOAD)]);
const PDF_BYTES = enc.encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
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

suite('Wave 39B Slice 1 (#12328): Daily Site Logs, Before/After Photos & Client Portal Progress Feed', () => {
  const dbName = `ludy_w39b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let secondMember: Person;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w39b-s1.test`;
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

  async function uploadSiteLogPhoto(
    who: Person,
    targetProjectId: string,
    siteLogId: string,
    bytes: Uint8Array,
    filename: string,
    opts?: {
      declaredType?: string;
      photoKind?: string;
      caption?: string;
      portalVisible?: boolean;
      sortOrder?: number;
    },
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: opts?.declaredType ?? 'application/octet-stream' }), filename);
    if (opts?.photoKind !== undefined) form.append('photoKind', opts.photoKind);
    if (opts?.caption !== undefined) form.append('caption', opts.caption);
    if (opts?.portalVisible !== undefined) form.append('portalVisible', String(opts.portalVisible));
    if (opts?.sortOrder !== undefined) form.append('sortOrder', String(opts.sortOrder));
    const res = await app.request(`/api/projects/${targetProjectId}/site-logs/${siteLogId}/photos`, {
      method: 'POST',
      body: form,
      headers: await authHeaders(who),
    });
    const body = (await res.json().catch(() => null)) as
      | ProjectSiteLogPhotoUploadResult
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
    secondMember = await createPerson('member2');
    viewer = await createPerson('viewer');
    otherOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Noi that An Khang')).orgId;
    orgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
      return r.rows[0]!.slug;
    });
    await inviteAndJoin(owner, member, 'member');
    await inviteAndJoin(owner, secondMember, 'member');
    await inviteAndJoin(owner, viewer, 'viewer');

    otherOrgId = (await createOrg(rt, asUser(otherOwner), 'Nha thau Khac')).orgId;

    projectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Thi cong noi that can ho Landmark 81',
        visibility: 'org',
        ownerUserId: owner.id,
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Cong trinh mat noi bo',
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

  it('supports daily site log CRUD, date uniqueness, publish lifecycle, RBAC, and private/cross-org isolation', async () => {
    // Viewer cannot create site log
    await expectErrorCode(
      exec(viewer, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-01',
        title: 'Nhat ky viewer',
      }),
      'FORBIDDEN',
    );

    // Draft log cannot set portalVisible = true
    await expectErrorCode(
      exec(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-01',
        title: 'Nhap sai trang thai',
        status: 'draft',
        portalVisible: true,
      }),
      'VALIDATION',
    );

    // Non-manager member cannot publish directly on create or enable portal visibility
    await expectErrorCode(
      exec(member, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-01',
        title: 'Thanh vien khong duoc phat hanh',
        status: 'published',
        portalVisible: true,
      }),
      'FORBIDDEN',
    );

    // Member CAN create a draft log
    const draftCreated = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-01',
        title: 'Thi cong dien nuoc tang 1',
        summary: 'Hoan thanh di ong am tuong phong khach',
        weather: 'sunny',
        crewCount: 6,
        workCompleted: 'Di ong ruot ga 45m, test ap luc nuoc 3 bar',
        blockers: 'Cho nha cung cap cap dien 2.5mm',
        safetyNotes: 'Toan doi deo mu bao ho day du',
      }),
    );
    expect(draftCreated.siteLog.status).toBe('draft');
    expect(draftCreated.siteLog.portalVisible).toBe(false);
    expect(draftCreated.siteLog.publishedAt).toBeNull();
    expect(draftCreated.summary.totalLogs).toBe(1);
    expect(draftCreated.summary.publishedCount).toBe(0);

    // Duplicate date on same project returns PROJECT_SITE_LOG_DATE_EXISTS
    await expectErrorCode(
      exec(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-01',
        title: 'Trung ngay 2026-12-01',
      }),
      'PROJECT_SITE_LOG_DATE_EXISTS',
    );

    // Member can edit draft fields, but cannot turn on portalVisible or publish
    const draftUpdated = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.update', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        crewCount: 7,
        summary: 'Hoan thanh di ong am tuong phong khach va bep',
      }),
    );
    expect(draftUpdated.siteLog.crewCount).toBe(7);

    await expectErrorCode(
      exec(member, 'projects.site_log.publish', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        status: 'published',
        portalVisible: true,
      }),
      'FORBIDDEN',
    );

    // Another non-manager member cannot delete member's draft log
    await expectErrorCode(
      exec(secondMember, 'projects.site_log.delete', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
      }),
      'FORBIDDEN',
    );

    // Owner publish with stale expectedUpdatedAt is rejected with CONFLICT (TOCTOU guard)
    await expectErrorCode(
      exec(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        status: 'published',
        portalVisible: true,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      }),
      'CONFLICT',
    );

    // Owner publishes with matching expectedUpdatedAt and enables portal visibility
    const published = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        status: 'published',
        portalVisible: true,
        expectedUpdatedAt: draftUpdated.siteLog.updatedAt,
      }),
    );
    expect(published.siteLog.status).toBe('published');
    expect(published.siteLog.portalVisible).toBe(true);
    expect(published.siteLog.publishedAt).not.toBeNull();
    expect(published.summary.publishedCount).toBe(1);
    expect(published.summary.portalVisibleCount).toBe(1);

    // Once published, non-manager member cannot update or delete it
    await expectErrorCode(
      exec(member, 'projects.site_log.update', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        title: 'Khong duoc sua ban da phat hanh',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.delete', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
      }),
      'FORBIDDEN',
    );

    // Viewer can read via get and list, with canEdit = false and canManage = false
    const viewerDetail = zProjectSiteLogDetail.parse(
      await query<ProjectSiteLogDetail>(viewer, 'projects.site_log.get', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
      }),
    );
    expect(viewerDetail.canEdit).toBe(false);
    expect(viewerDetail.canManage).toBe(false);
    expect(viewerDetail.siteLog.id).toBe(draftCreated.siteLog.id);

    // Unpublishing back to draft automatically clears portalVisible and publishedAt
    const unpublished = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
        status: 'draft',
      }),
    );
    expect(unpublished.siteLog.status).toBe('draft');
    expect(unpublished.siteLog.portalVisible).toBe(false);
    expect(unpublished.siteLog.publishedAt).toBeNull();

    // Member can delete their own unpublished draft log
    const deleted = zProjectSiteLogDeleteResult.parse(
      await exec<ProjectSiteLogDeleteResult>(member, 'projects.site_log.delete', {
        projectId,
        siteLogId: draftCreated.siteLog.id,
      }),
    );
    expect(deleted.deleted).toBe(true);
    expect(deleted.summary.totalLogs).toBe(0);

    // Private project isolation & cross-org RLS denial
    const privLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId: privateProjectId,
        logDate: '2026-12-02',
        title: 'Nhat ky du an mat',
      }),
    ).siteLog;
    await expectErrorCode(
      query(member, 'projects.site_log.get', { projectId: privateProjectId, siteLogId: privLog.id }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOwner, 'projects.site_log.get', { projectId: privateProjectId, siteLogId: privLog.id }, otherOrgId),
      'PROJECT_NOT_FOUND',
    );
  });

  it('enforces photo upload allowlist, 10 MiB and 20-photo caps, safe headers, and zero orphan blobs', async () => {
    const log = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-05',
        title: 'Nhat ky thu nghiem anh',
      }),
    ).siteLog;

    const initialBlobCount = store.blobs.size;

    // Viewer cannot upload photo
    const viewerUp = await uploadSiteLogPhoto(viewer, projectId, log.id, PNG_BYTES, 'viewer.png', {
      declaredType: 'image/png',
    });
    expect(viewerUp.status).toBe(403);
    expect(store.blobs.size).toBe(initialBlobCount);

    // Non-manager member cannot upload with portalVisible = true
    const memberPortalUp = await uploadSiteLogPhoto(member, projectId, log.id, PNG_BYTES, 'portal.png', {
      declaredType: 'image/png',
      portalVisible: true,
    });
    expect(memberPortalUp.status).toBe(403);
    expect(store.blobs.size).toBe(initialBlobCount);

    // SVG, HTML, and PDF are all rejected with 415 UNSUPPORTED_FILE_TYPE and zero orphan blobs
    for (const [bytes, name, mime] of [
      [SVG_BYTES, 'xss.svg', 'image/svg+xml'],
      [HTML_BYTES, 'fake.png', 'image/png'],
      [PDF_BYTES, 'drawing.pdf', 'application/pdf'],
    ] as const) {
      const bad = await uploadSiteLogPhoto(owner, projectId, log.id, bytes, name, { declaredType: mime });
      expect(bad.status).toBe(415);
      expect(store.blobs.size).toBe(initialBlobCount);
    }

    // Oversized > 10 MiB payload is rejected with 413 TOO_LARGE and zero orphan blobs
    const tooBig = new Uint8Array(PROJECT_SITE_LOG_PHOTO_MAX_BYTES + 1024);
    tooBig.set(PNG_BYTES, 0);
    const bigRes = await uploadSiteLogPhoto(owner, projectId, log.id, tooBig, 'huge.png', {
      declaredType: 'image/png',
    });
    expect(bigRes.status).toBe(413);
    expect(store.blobs.size).toBe(initialBlobCount);

    // Valid PNG (with deceptive .html filename -> rewritten to .png), JPEG, and WebP succeed
    const pngUp = await uploadSiteLogPhoto(member, projectId, log.id, PNG_BYTES, 'before-room.html', {
      declaredType: 'text/html',
      photoKind: 'before',
      caption: 'Hien trang truoc thi cong',
      sortOrder: 0,
    });
    expect(pngUp.status).toBe(201);
    const photo1 = zProjectSiteLogPhotoUploadResult.parse(pngUp.body).photo;
    expect(photo1.contentType).toBe('image/png');
    expect(photo1.filename.endsWith('.png')).toBe(true);
    expect(photo1.photoKind).toBe('before');
    expect(photo1.portalVisible).toBe(false);

    // Attaching a photo bumps parent siteLog.updatedAt so stale publish expectedUpdatedAt is rejected
    const afterAttachDetail = zProjectSiteLogDetail.parse(
      await query<ProjectSiteLogDetail>(owner, 'projects.site_log.get', { projectId, siteLogId: log.id }),
    );
    expect(afterAttachDetail.siteLog.updatedAt).not.toBe(log.updatedAt);
    await expectErrorCode(
      exec(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: log.id,
        status: 'published',
        expectedUpdatedAt: log.updatedAt,
      }),
      'CONFLICT',
    );

    const jpgUp = await uploadSiteLogPhoto(owner, projectId, log.id, JPEG_BYTES, 'after-room.jpeg', {
      declaredType: 'image/jpeg',
      photoKind: 'after',
      caption: 'Hoan thien op lat',
      portalVisible: true,
      sortOrder: 1,
    });
    expect(jpgUp.status).toBe(201);
    const photo2 = zProjectSiteLogPhotoUploadResult.parse(jpgUp.body).photo;
    expect(photo2.contentType).toBe('image/jpeg');
    expect(photo2.filename.endsWith('.jpg')).toBe(true);
    expect(photo2.portalVisible).toBe(true);

    const webpUp = await uploadSiteLogPhoto(owner, projectId, log.id, WEBP_BYTES, 'detail.webp', {
      declaredType: 'image/webp',
      photoKind: 'progress',
      sortOrder: 2,
    });
    expect(webpUp.status).toBe(201);
    const photo3 = zProjectSiteLogPhotoUploadResult.parse(webpUp.body).photo;
    expect(photo3.contentType).toBe('image/webp');
    expect(photo3.filename.endsWith('.webp')).toBe(true);

    // Authenticated download streams verified bytes with attachment CSP & nosniff headers
    const dlRes = await app.request(`/api/projects/site-logs/photos/${photo1.id}`, {
      method: 'GET',
      headers: await authHeaders(viewer),
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('image/png');
    expect(dlRes.headers.get('content-disposition')).toContain('attachment');
    expect(dlRes.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlRes.headers.get('cache-control')).toBe('private, no-store');
    expect(dlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(dlRes.headers.get('x-robots-tag')).toBe('noindex');
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Cross-org download is denied with 404
    const otherOrgSlug = await admin(async (c) => {
      const r = await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [otherOrgId]);
      return r.rows[0]!.slug;
    });
    const crossOrgDl = await app.request(`/api/projects/site-logs/photos/${photo1.id}`, {
      method: 'GET',
      headers: await authHeaders(otherOwner, otherOrgSlug),
    });
    expect(crossOrgDl.status).toBe(404);

    // Photo metadata update & delete RBAC (and parent updatedAt versioning)
    const beforePhotoUpdateAt = (
      await query<ProjectSiteLogDetail>(owner, 'projects.site_log.get', { projectId, siteLogId: log.id })
    ).siteLog.updatedAt;
    const updatedPhoto = zProjectSiteLogPhotoMutateResult.parse(
      await exec<ProjectSiteLogPhotoMutateResult>(member, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: log.id,
        photoId: photo1.id,
        caption: 'Hien trang truoc khi son lot',
      }),
    ).photo;
    expect(updatedPhoto.caption).toBe('Hien trang truoc khi son lot');
    const afterPhotoUpdateAt = (
      await query<ProjectSiteLogDetail>(owner, 'projects.site_log.get', { projectId, siteLogId: log.id })
    ).siteLog.updatedAt;
    expect(afterPhotoUpdateAt).not.toBe(beforePhotoUpdateAt);
    await expectErrorCode(
      exec(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: log.id,
        status: 'published',
        expectedUpdatedAt: beforePhotoUpdateAt,
      }),
      'CONFLICT',
    );

    await expectErrorCode(
      exec(member, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: log.id,
        photoId: photo1.id,
        portalVisible: true,
      }),
      'FORBIDDEN',
    );

    // Empty photo_update patch is rejected with 422 VALIDATION (never 500)
    await expectErrorCode(
      exec(owner, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: log.id,
        photoId: photo1.id,
      }),
      'VALIDATION',
    );

    // Non-manager member cannot delete their own draft log when it contains a manager-uploaded or portal-visible photo
    await expectErrorCode(
      exec(member, 'projects.site_log.delete', {
        projectId,
        siteLogId: log.id,
      }),
      'FORBIDDEN',
    );

    // Fill remaining slots up to PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG (20) and verify 21st is blocked with zero orphan blob
    for (let i = 3; i < PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG; i += 1) {
      const up = await uploadSiteLogPhoto(owner, projectId, log.id, PNG_BYTES, `slot-${i}.png`, {
        declaredType: 'image/png',
        sortOrder: i,
      });
      expect(up.status).toBe(201);
    }
    const blobsAtCap = store.blobs.size;
    const overflow = await uploadSiteLogPhoto(owner, projectId, log.id, PNG_BYTES, 'slot-21.png', {
      declaredType: 'image/png',
    });
    expect(overflow.status).toBe(409);
    expect((overflow.body as { code?: string } | null)?.code).toBe('PROJECT_SITE_LOG_PHOTO_LIMIT');
    expect(store.blobs.size).toBe(blobsAtCap);

    // Delete one photo and check photo_delete result + parent updatedAt bump
    const beforePhotoDeleteAt = (
      await query<ProjectSiteLogDetail>(owner, 'projects.site_log.get', { projectId, siteLogId: log.id })
    ).siteLog.updatedAt;
    const delPhoto = zProjectSiteLogPhotoDeleteResult.parse(
      await exec<ProjectSiteLogPhotoDeleteResult>(owner, 'projects.site_log.photo_delete', {
        projectId,
        siteLogId: log.id,
        photoId: photo3.id,
      }),
    );
    expect(delPhoto.deleted).toBe(true);
    expect(delPhoto.storageKey).toContain(photo3.id);
    const afterPhotoDeleteAt = (
      await query<ProjectSiteLogDetail>(owner, 'projects.site_log.get', { projectId, siteLogId: log.id })
    ).siteLog.updatedAt;
    expect(afterPhotoDeleteAt).not.toBe(beforePhotoDeleteAt);
    await expectErrorCode(
      exec(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: log.id,
        status: 'published',
        expectedUpdatedAt: beforePhotoDeleteAt,
      }),
      'CONFLICT',
    );

    // Clean up test log
    await exec(owner, 'projects.site_log.delete', { projectId, siteLogId: log.id });
  });

  it('serves sanitized Client Portal siteLogs feed and gates POST /api/projects/portal/site-log/photo with OTP and opaque 404', async () => {
    const internalBlocker = 'SECRET_BLOCKER_NEVER_EXPOSED_TO_CLIENT';
    const internalSafety = 'SECRET_SAFETY_NOTE_NEVER_EXPOSED_TO_CLIENT';

    // 1. Published + portalVisible log with one visible photo and one hidden photo
    const pubLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-10',
        title: 'Hoan thien son nuoc phong khach',
        summary: 'Da son 2 lop son phu mau trang su',
        weather: 'cloudy',
        crewCount: 5,
        workCompleted: 'Son lot 1 lop, son phu 2 lop',
        blockers: internalBlocker,
        safetyNotes: internalSafety,
        status: 'published',
        portalVisible: true,
      }),
    ).siteLog;

    const visiblePhoto = zProjectSiteLogPhotoUploadResult.parse(
      (
        await uploadSiteLogPhoto(owner, projectId, pubLog.id, PNG_BYTES, 'after-paint.png', {
          declaredType: 'image/png',
          photoKind: 'after',
          caption: 'Tuong phong khach sau son',
          portalVisible: true,
          sortOrder: 0,
        })
      ).body,
    ).photo;

    const hiddenPhoto = zProjectSiteLogPhotoUploadResult.parse(
      (
        await uploadSiteLogPhoto(owner, projectId, pubLog.id, JPEG_BYTES, 'internal-issue.jpg', {
          declaredType: 'image/jpeg',
          photoKind: 'issue',
          caption: 'Anh noi bo khong chia se',
          portalVisible: false,
          sortOrder: 1,
        })
      ).body,
    ).photo;

    // 2. Draft log (must never appear in portal)
    const draftLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-11',
        title: 'Ban nhap noi bo',
        summary: 'Chua duyet',
      }),
    ).siteLog;
    const draftPhoto = zProjectSiteLogPhotoUploadResult.parse(
      (
        await uploadSiteLogPhoto(owner, projectId, draftLog.id, PNG_BYTES, 'draft-photo.png', {
          declaredType: 'image/png',
          portalVisible: true,
        })
      ).body,
    ).photo;

    // 3. Published but portalVisible = false log (must never appear in portal)
    const internalPubLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-12',
        title: 'Ban phat hanh noi bo',
        status: 'published',
        portalVisible: false,
      }),
    ).siteLog;
    const internalPubPhoto = zProjectSiteLogPhotoUploadResult.parse(
      (
        await uploadSiteLogPhoto(owner, projectId, internalPubLog.id, PNG_BYTES, 'internal-pub.png', {
          declaredType: 'image/png',
          portalVisible: true,
        })
      ).body,
    ).photo;

    // Verify list filters & summary
    const listRes = zProjectSiteLogListResult.parse(
      await query<ProjectSiteLogListResult>(owner, 'projects.site_log.list', {
        projectId,
        portalVisible: true,
      }),
    );
    expect(listRes.items.map((x) => x.id)).toEqual([pubLog.id]);
    expect(listRes.summary.totalLogs).toBeGreaterThanOrEqual(3);
    expect(listRes.summary.portalVisibleCount).toBe(1);

    // Create open portal link (no OTP)
    const token = randomBytes(32).toString('base64url');
    const link = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Cong khach hang Site Log',
      tokenHash: tokenSha256(token),
      expiresInDays: 30,
      allowClientFeedback: true,
    });

    // portal_link_open_v2 returns ONLY published portal_visible site logs and ONLY portal_visible photos, with strict field stripping
    const view = await portalView(rt, { token });
    expect(view).not.toBeNull();
    expect(view?.requiresEmailOtp).toBe(false);
    if (!view || view.requiresEmailOtp) throw new Error('expected open portal view');
    const rawJson = JSON.stringify(view);
    expect(rawJson).not.toContain(internalBlocker);
    expect(rawJson).not.toContain(internalSafety);
    expect(rawJson).not.toContain(draftLog.id);
    expect(rawJson).not.toContain(internalPubLog.id);
    expect(rawJson).not.toContain(hiddenPhoto.id);
    expect(rawJson).not.toContain(visiblePhoto.sha256);

    const portalSiteLogs = view.siteLogs ?? [];
    expect(portalSiteLogs).toHaveLength(1);
    const firstLog = portalSiteLogs[0]!;
    expect(firstLog.id).toBe(pubLog.id);
    expect(firstLog.logDate).toBe('2026-12-10');
    expect(firstLog.title).toBe('Hoan thien son nuoc phong khach');
    expect(firstLog.summary).toBe('Da son 2 lop son phu mau trang su');
    expect(firstLog.weather).toBe('cloudy');
    expect(firstLog.crewCount).toBe(5);
    expect(firstLog.workCompleted).toBe('Son lot 1 lop, son phu 2 lop');
    expect('blockers' in firstLog).toBe(false);
    expect('safetyNotes' in firstLog).toBe(false);
    expect('createdBy' in firstLog).toBe(false);
    expect(firstLog.photos).toHaveLength(1);
    expect(firstLog.photos[0]!.id).toBe(visiblePhoto.id);
    expect('storageKey' in firstLog.photos[0]!).toBe(false);
    expect('sha256' in firstLog.photos[0]!).toBe(false);
    expect('uploadedBy' in firstLog.photos[0]!).toBe(false);

    // GET on /api/projects/portal/site-log/photo is refused (POST-only: unauthenticated hits /api/* auth -> 401, authenticated -> 404)
    const getUnauthRes = await app.request('/api/projects/portal/site-log/photo', { method: 'GET' });
    expect(getUnauthRes.status).toBe(401);
    const getAuthRes = await app.request('/api/projects/portal/site-log/photo', {
      method: 'GET',
      headers: await authHeaders(owner),
    });
    expect(getAuthRes.status).toBe(404);

    // POST /api/projects/portal/site-log/photo succeeds for visible photo via x-portal-token header
    const photoRes = await app.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ photoId: visiblePhoto.id }),
    });
    expect(photoRes.status).toBe(200);
    expect(photoRes.headers.get('content-type')).toBe('image/png');
    expect(photoRes.headers.get('content-disposition')).toContain('attachment');
    expect(photoRes.headers.get('content-security-policy')).toBe(PROJECT_ATTACHMENT_CSP);
    expect(photoRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(photoRes.headers.get('cache-control')).toBe('no-store');
    expect(photoRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(photoRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(new Uint8Array(await photoRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Also works when capability token is passed in JSON body
    const bodyTokenRes = await app.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, photoId: visiblePhoto.id }),
    });
    expect(bodyTokenRes.status).toBe(200);

    // Uniform opaque 404 for hidden photo, draft log photo, and published-but-internal log photo
    for (const blockedPhotoId of [hiddenPhoto.id, draftPhoto.id, internalPubPhoto.id, randomUUID()]) {
      const blocked = await app.request('/api/projects/portal/site-log/photo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PORTAL_TOKEN_HEADER]: token,
        },
        body: JSON.stringify({ photoId: blockedPhotoId }),
      });
      expect(blocked.status).toBe(404);
    }

    // OTP-gated link returns 401 without session, then 200 with valid OTP session header
    const otpToken = randomBytes(32).toString('base64url');
    const otpLink = await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'OTP Site Log Link',
      tokenHash: tokenSha256(otpToken),
      expiresInDays: 30,
      allowedEmails: ['client-sitelog@example.com'],
    });
    const otpDenied = await app.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: otpToken,
      },
      body: JSON.stringify({ photoId: visiblePhoto.id }),
    });
    expect(otpDenied.status).toBe(401);

    const otpSession = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: otpLink.link.id,
      tokenHash: tokenSha256(otpToken),
      emailHash: sha256Hex('client-sitelog@example.com'),
      linkExpiresAt: otpLink.link.expiresAt,
    });
    const otpAllowed = await app.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: otpToken,
        [PORTAL_SESSION_HEADER]: otpSession.value,
      },
      body: JSON.stringify({ photoId: visiblePhoto.id }),
    });
    expect(otpAllowed.status).toBe(200);

    // Uniform opaque 404 when org lacks projects entitlement
    const unentitledRes = await appUnentitled.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ photoId: visiblePhoto.id }),
    });
    expect(unentitledRes.status).toBe(404);

    // Uniform opaque 404 when projects app is toggled off, then restore
    try {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['projects']::text[] WHERE org_id = $1`, [orgId]),
      );
      const appOffRes = await app.request('/api/projects/portal/site-log/photo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
        body: JSON.stringify({ photoId: visiblePhoto.id }),
      });
      expect(appOffRes.status).toBe(404);
    } finally {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]),
      );
    }

    // Uniform opaque 404 when portal link is revoked
    await exec(owner, 'projects.portal.link.revoke', { portalLinkId: link.link.id });
    const revokedRes = await app.request('/api/projects/portal/site-log/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ photoId: visiblePhoto.id }),
    });
    expect(revokedRes.status).toBe(404);
  });

  it('strips GPS/device/XMP metadata from JPEG, PNG, and WebP site log photos before storing and serving via Client Portal (#12339)', async () => {
    const metaLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-15',
        title: 'Nhat ky kiem thu EXIF strip',
        status: 'published',
        portalVisible: true,
      }),
    ).siteLog;

    // 1. Build a JPEG carrying GPS EXIF + device Make/Model + XMP APP1 + COM + Orientation 6
    const makeBytes = enc.encode('Apple\0');
    const modelBytes = enc.encode('iPhone 16 Pro\0');
    const gpsBytes = enc.encode('GPS_HOME_10.7769N_106.7009E\0');
    const dataStart = 8 + 2 + 4 * 12 + 4;
    const tiff = new Uint8Array(dataStart + makeBytes.byteLength + modelBytes.byteLength + gpsBytes.byteLength);
    tiff[0] = 0x49; // II little-endian
    tiff[1] = 0x49;
    const tv = new DataView(tiff.buffer);
    tv.setUint16(2, 42, true);
    tv.setUint32(4, 8, true);
    tv.setUint16(8, 4, true);
    // Entry 0: Make
    tv.setUint16(10, 0x010f, true);
    tv.setUint16(12, 2, true);
    tv.setUint32(14, makeBytes.byteLength, true);
    tv.setUint32(18, dataStart, true);
    // Entry 1: Model
    tv.setUint16(22, 0x0110, true);
    tv.setUint16(24, 2, true);
    tv.setUint32(26, modelBytes.byteLength, true);
    tv.setUint32(30, dataStart + makeBytes.byteLength, true);
    // Entry 2: Orientation = 6
    tv.setUint16(34, 0x0112, true);
    tv.setUint16(36, 3, true);
    tv.setUint32(38, 1, true);
    tv.setUint16(42, 6, true);
    // Entry 3: GPSInfo pointer
    tv.setUint16(46, 0x8825, true);
    tv.setUint16(48, 4, true);
    tv.setUint32(50, 1, true);
    tv.setUint32(54, dataStart + makeBytes.byteLength + modelBytes.byteLength, true);
    tiff.set(makeBytes, dataStart);
    tiff.set(modelBytes, dataStart + makeBytes.byteLength);
    tiff.set(gpsBytes, dataStart + makeBytes.byteLength + modelBytes.byteLength);

    const rawJpegWithExif = buildValidJpeg([
      buildJpegSegment(0xe1, concatBytes(enc.encode('Exif\0\0'), tiff)),
      buildJpegSegment(0xe1, enc.encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>JPEG_XMP_SECRET</x:xmpmeta>')),
      buildJpegSegment(0xfe, enc.encode('JPEG_COMMENT_SECRET')),
    ]);

    // 2. Build a PNG carrying eXIf (GPS/device) + tEXt + iTXt (XMP)
    const rawPngWithMeta = buildValidPng([
      buildPngChunk('eXIf', enc.encode('MM\0*GPS_PNG_SECRET_IPHONE16')),
      buildPngChunk('tEXt', enc.encode('Author\0PNG_TEXT_SECRET')),
      buildPngChunk('iTXt', enc.encode('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>PNG_XMP_SECRET</x:xmpmeta>')),
    ]);

    // 3. Build an extended VP8X WebP carrying EXIF (GPS/device) + XMP chunks (flags 0x0c)
    const vp8xPayload = Uint8Array.of(0x0c, 0, 0, 0, 15, 0, 0, 7, 0, 0);
    const rawWebpWithMeta = buildValidWebp([
      buildRiffChunk('VP8X', vp8xPayload),
      buildRiffChunk('VP8 ', VALID_VP8_PAYLOAD),
      buildRiffChunk('EXIF', enc.encode('MM\0*GPS_WEBP_SECRET_DEVICE')),
      buildRiffChunk('XMP ', enc.encode('<x:xmpmeta>WEBP_XMP_SECRET</x:xmpmeta>')),
    ]);

    // Malformed truncated JPEG is rejected fail-closed with 415 and zero orphan blobs
    const blobsBeforeBad = store.blobs.size;
    const malformedJpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46);
    const badRes = await uploadSiteLogPhoto(owner, projectId, metaLog.id, malformedJpeg, 'broken.jpg', {
      declaredType: 'image/jpeg',
      portalVisible: true,
    });
    expect(badRes.status).toBe(415);
    expect(store.blobs.size).toBe(blobsBeforeBad);

    const jpgUpload = await uploadSiteLogPhoto(owner, projectId, metaLog.id, rawJpegWithExif, 'camera-gps.jpg', {
      declaredType: 'image/jpeg',
      portalVisible: true,
      sortOrder: 0,
    });
    expect(jpgUpload.status).toBe(201);
    const jpgPhoto = zProjectSiteLogPhotoUploadResult.parse(jpgUpload.body).photo;

    const pngUpload = await uploadSiteLogPhoto(owner, projectId, metaLog.id, rawPngWithMeta, 'screen-gps.png', {
      declaredType: 'image/png',
      portalVisible: true,
      sortOrder: 1,
    });
    expect(pngUpload.status).toBe(201);
    const pngPhoto = zProjectSiteLogPhotoUploadResult.parse(pngUpload.body).photo;

    const webpUpload = await uploadSiteLogPhoto(owner, projectId, metaLog.id, rawWebpWithMeta, 'site-gps.webp', {
      declaredType: 'image/webp',
      portalVisible: true,
      sortOrder: 2,
    });
    expect(webpUpload.status).toBe(201);
    const webpPhoto = zProjectSiteLogPhotoUploadResult.parse(webpUpload.body).photo;

    const portalToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>(owner, 'projects.portal.link.create', {
      projectId,
      label: 'Portal EXIF Verify',
      tokenHash: tokenSha256(portalToken),
      expiresInDays: 7,
    });

    const fetchPortalPhoto = async (photoId: string) => {
      const res = await app.request('/api/projects/portal/site-log/photo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PORTAL_TOKEN_HEADER]: portalToken,
        },
        body: JSON.stringify({ photoId }),
      });
      expect(res.status).toBe(200);
      return new Uint8Array(await res.arrayBuffer());
    };

    const jpgPortalBytes = await fetchPortalPhoto(jpgPhoto.id);
    const pngPortalBytes = await fetchPortalPhoto(pngPhoto.id);
    const webpPortalBytes = await fetchPortalPhoto(webpPhoto.id);

    // JPEG: zero GPS/device/XMP/comment bytes, Orientation 6 preserved, stored sha256/sizeBytes match cleaned bytes
    for (const secret of ['GPS_HOME_10.7769N_106.7009E', 'Apple', 'iPhone 16 Pro', 'JPEG_XMP_SECRET', 'JPEG_COMMENT_SECRET']) {
      expect(containsAscii(jpgPortalBytes, secret)).toBe(false);
    }
    expect(readJpegExifOrientation(jpgPortalBytes)).toBe(6);
    expect(imageSize(jpgPortalBytes, 'image/jpeg')).toEqual({ width: 8, height: 16 });
    expect(jpgPhoto.sizeBytes).toBe(jpgPortalBytes.byteLength);
    expect(jpgPhoto.sizeBytes).toBeLessThan(rawJpegWithExif.byteLength);
    expect(jpgPhoto.sha256).toBe(sha256Hex(jpgPortalBytes));
    expect(jpgPhoto.sha256).not.toBe(sha256Hex(rawJpegWithExif));

    // PNG: zero eXIf/tEXt/iTXt bytes, stored sha256/sizeBytes match cleaned bytes
    for (const secret of ['GPS_PNG_SECRET_IPHONE16', 'PNG_TEXT_SECRET', 'PNG_XMP_SECRET']) {
      expect(containsAscii(pngPortalBytes, secret)).toBe(false);
    }
    expect(imageSize(pngPortalBytes, 'image/png')).toEqual({ width: 16, height: 8 });
    expect(pngPhoto.sizeBytes).toBe(pngPortalBytes.byteLength);
    expect(pngPhoto.sizeBytes).toBeLessThan(rawPngWithMeta.byteLength);
    expect(pngPhoto.sha256).toBe(sha256Hex(pngPortalBytes));
    expect(pngPhoto.sha256).not.toBe(sha256Hex(rawPngWithMeta));

    // WebP: zero EXIF/XMP bytes, VP8X flags cleared, RIFF size updated, stored sha256/sizeBytes match cleaned bytes
    for (const secret of ['GPS_WEBP_SECRET_DEVICE', 'WEBP_XMP_SECRET']) {
      expect(containsAscii(webpPortalBytes, secret)).toBe(false);
    }
    expect(webpPortalBytes[20]).toBe(0x00);
    expect(new DataView(webpPortalBytes.buffer, webpPortalBytes.byteOffset, webpPortalBytes.byteLength).getUint32(4, true)).toBe(
      webpPortalBytes.byteLength - 8,
    );
    expect(webpPhoto.sizeBytes).toBe(webpPortalBytes.byteLength);
    expect(webpPhoto.sizeBytes).toBeLessThan(rawWebpWithMeta.byteLength);
    expect(webpPhoto.sha256).toBe(sha256Hex(webpPortalBytes));
    expect(webpPhoto.sha256).not.toBe(sha256Hex(rawWebpWithMeta));

    // Confirm persisted DB columns match cleaned bytes (cast bigint size_bytes::int for raw pg.Client)
    const dbRows = await admin((c) =>
      c.query<{ id: string; size_bytes: number; sha256: string }>(
        `SELECT id, size_bytes::int AS size_bytes, sha256
           FROM ludy_projects.project_site_log_photo
          WHERE org_id = $1 AND site_log_id = $2`,
        [orgId, metaLog.id],
      ),
    );
    const byId = new Map(dbRows.rows.map((r) => [r.id, { ...r, size_bytes: Number(r.size_bytes) }]));
    expect(byId.get(jpgPhoto.id)).toEqual({ id: jpgPhoto.id, size_bytes: jpgPortalBytes.byteLength, sha256: sha256Hex(jpgPortalBytes) });
    expect(byId.get(pngPhoto.id)).toEqual({ id: pngPhoto.id, size_bytes: pngPortalBytes.byteLength, sha256: sha256Hex(pngPortalBytes) });
    expect(byId.get(webpPhoto.id)).toEqual({ id: webpPhoto.id, size_bytes: webpPortalBytes.byteLength, sha256: sha256Hex(webpPortalBytes) });
  });

  it('redacts all 7 site-log PII columns on PDPL erasure, exports in offboarding snapshot, and purges rows + blobs in org_purge', async () => {
    const pdplEmail = 'pdpl-sitelog-888@example.com';
    const pdplLog = zProjectSiteLogMutateResult.parse(
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-20',
        title: `Nhat ky cua ${pdplEmail}`,
        summary: `Tom tat gui ${pdplEmail}`,
        workCompleted: `Hang muc nghiem thu voi ${pdplEmail}`,
        blockers: `Cho xac nhan tu ${pdplEmail}`,
        safetyNotes: `Giam sat an toan ${pdplEmail}`,
      }),
    ).siteLog;
    const pdplPhoto = zProjectSiteLogPhotoUploadResult.parse(
      (
        await uploadSiteLogPhoto(owner, projectId, pdplLog.id, PNG_BYTES, `site ${pdplEmail} photo.png`, {
          declaredType: 'image/png',
          caption: `Anh chup cung ${pdplEmail}`,
        })
      ).body,
    ).photo;

    // Offboarding export snapshot includes both site log tables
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
    const exportedLogs = await snapshotOf('projects.project_site_log');
    const exportedPhotos = await snapshotOf('projects.project_site_log_photo');
    expect(exportedLogs.some((r) => r.id === pdplLog.id)).toBe(true);
    expect(exportedPhotos.some((r) => r.id === pdplPhoto.id)).toBe(true);

    // PDPL erasure redacts all 7 free-text PII columns cleanly without CHECK violations
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin(async (c) => {
      const l = await c.query<{
        title: string;
        summary: string;
        work_completed: string;
        blockers: string;
        safety_notes: string;
      }>(
        `SELECT title, summary, work_completed, blockers, safety_notes
           FROM ludy_projects.project_site_log
          WHERE org_id = $1 AND id = $2`,
        [orgId, pdplLog.id],
      );
      const p = await c.query<{ caption: string; filename: string }>(
        `SELECT caption, filename
           FROM ludy_projects.project_site_log_photo
          WHERE org_id = $1 AND id = $2`,
        [orgId, pdplPhoto.id],
      );
      return { log: l.rows[0]!, photo: p.rows[0]! };
    });
    for (const val of [
      afterErase.log.title,
      afterErase.log.summary,
      afterErase.log.work_completed,
      afterErase.log.blockers,
      afterErase.log.safety_notes,
      afterErase.photo.caption,
      afterErase.photo.filename,
    ]) {
      expect(val).not.toContain(pdplEmail);
    }

    // org_purge deletes both tables cleanly in FK order and deletes site log photo blobs
    const purgeOwner = await createPerson('purge-owner-39b');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 39B');
    const purgeOrgId = purgeOrgRes.orgId;
    const purgeProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 39B', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeLog = (
      await rt.execute<ProjectSiteLogMutateResult>(
        'projects.site_log.create',
        { projectId: purgeProjectId, logDate: '2026-12-21', title: 'Site log to purge' },
        { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
      )
    ).siteLog;
    const purgePhotoId = randomUUID();
    const purgeKey = projectTaskAttachmentKey(purgeOrgId, purgePhotoId);
    await store.put(purgeKey, PNG_BYTES);
    await rt.execute(
      'projects.site_log.photo_attach',
      {
        photoId: purgePhotoId,
        projectId: purgeProjectId,
        siteLogId: purgeLog.id,
        photoKind: 'progress',
        caption: 'Purge me',
        sortOrder: 0,
        filename: 'purge.png',
        contentType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        sha256: sha256Hex(PNG_BYTES),
        storageKey: purgeKey,
        portalVisible: false,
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
      reason: 'Wave 39B purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');
    expect(store.blobs.has(purgeKey)).toBe(false);

    const remaining = await admin(async (c) => {
      const l = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_site_log WHERE org_id = $1`,
        [purgeOrgId],
      );
      const p = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_site_log_photo WHERE org_id = $1`,
        [purgeOrgId],
      );
      return Number(l.rows[0]?.n ?? 0) + Number(p.rows[0]?.n ?? 0);
    });
    expect(remaining).toBe(0);
  });
});
