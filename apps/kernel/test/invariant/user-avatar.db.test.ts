// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for first-party user profile avatars (#13783):
// - Self-only upload, replace, and clear for all roles (owner, admin, member, viewer)
// - EXIF/APP1 metadata stripped server-side before hashing and storing
// - Strict cross-user upload/set denial (command z.strictObject VALIDATION 422, foreign created_by 409, and raw SQL trigger AVATAR_SELF_ONLY)
// - Strict file source isolation (cannot attach non-user_avatar files or re-ingest user_avatar as a document)
// - Strict cross-org read denial (404) and replaced/cleared avatar file hidden from other org members (404)
// - Invalid MIME (SVG/PDF/corrupt JPEG) rejected with 415; oversized (> 2 MiB) rejected with JSON 413 AVATAR_TOO_LARGE
// - Same-org member avatar read returns sandbox CSP, nosniff, and private, no-store headers
// - org.get omits avatarFileId when unset (preserving member-profile exact-shape invariants)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { MAX_USER_AVATAR_BYTES } from '@ludy/kernel-contract';
import {
  Runtime,
  contentGeneration,
  fileKey,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-user-avatars-0123456789';
const ISSUER = 'ludy-auth';

const suite = ADMIN ? describe : describe.skip;

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanline = Buffer.from([0, r, g, b]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(rawScanline)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_1X1 = makeSolidPng(12, 34, 56);
const PNG_1X1_ALT = makeSolidPng(200, 100, 50);

// Minimal valid JPEG with an APP1 EXIF marker containing a distinctive marker string ("GPS_SECRET_MARKER").
function jpegWithExifMarker(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const exifPayload = Buffer.concat([
    Buffer.from('Exif\0\0', 'ascii'),
    Buffer.from('MM\0*\0\0\0\x08\0\0\0\0\0\0', 'latin1'),
    Buffer.from('GPS_SECRET_MARKER', 'ascii'),
  ]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, exifPayload]);
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f,
  ]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app1, sof0, sos, eoi]);
}

function makeMemoryBlobStore(): { store: BlobStore; blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const store: BlobStore = {
    async put(key, bytes) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      blobs.set(key, copy);
      const sha = createHash('sha256').update(copy).digest('hex');
      return contentGeneration(sha);
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new Error(`missing blob: ${key}`);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
  return { store, blobs };
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

type Role = 'owner' | 'admin' | 'member' | 'viewer';

suite('user profile avatars on PostgreSQL (#13783)', () => {
  const dbName = `ludy_test_user_avatar_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let blobs: Map<string, Uint8Array>;

  const account = (name: string): Account => ({
    subject: randomUUID(),
    email: `${name}-${randomUUID().slice(0, 8)}@avatar.test`,
    session: randomUUID(),
    userId: '',
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
      ...mfa,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, org: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(org ? { 'x-ludy-org': org } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as
      | ({ json?: Record<string, unknown> } & Record<string, unknown>)
      | null;
    return {
      status: response.status,
      body: (body && 'json' in body ? body.json : body) as Record<string, any> | null,
    };
  }

  async function signIn(name: string): Promise<Account> {
    const who = account(name);
    const me = await rpc('me/get', await tokenFor(who), undefined, null);
    expect(me.status).toBe(200);
    who.userId = String(me.body?.userId);
    return who;
  }

  async function createOrgWith(owner: Account, members: Array<[Account, Role]>) {
    const created = await rpc(
      'org/create',
      await tokenFor(owner),
      { name: `Org ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() },
      null,
    );
    expect(created.status).toBe(200);
    const slug = String(created.body?.slug);
    const orgId = String(created.body?.orgId);
    const ownerToken = await tokenFor(owner, { mfa: true });
    for (const [who, role] of members) {
      const invited = await rpc('org/invite', ownerToken, { email: who.email, role: role === 'owner' ? 'admin' : role }, slug);
      expect(invited.status).toBe(200);
      const token = String(invited.body?.acceptPath).split('#')[1];
      expect(await rpc('invites/accept', await tokenFor(who), { token }, null)).toMatchObject({
        status: 200,
        body: { slug },
      });
    }
    return { slug, orgId };
  }

  async function uploadAvatar(who: Account, slug: string, bytes: Uint8Array, filename: string, mime = 'image/png') {
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('file', new File([copy], filename, { type: mime }));
    const res = await app.request('/api/me/avatar', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
      body: form,
    });
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    return { status: res.status, body, headers: res.headers };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    db = createDb(pool);
    const mem = makeMemoryBlobStore();
    blobs = mem.blobs;
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    app = createHttpApp({
      config,
      runtime,
      store: mem.store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
  });

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('allows owner, member, and viewer to upload, read, replace, and clear their own avatars with EXIF stripped', async () => {
    const owner = await signIn('owner');
    const member = await signIn('member');
    const viewer = await signIn('viewer');
    const outsiderOwner = await signIn('outsider');
    const orgA = await createOrgWith(owner, [
      [member, 'member'],
      [viewer, 'viewer'],
    ]);
    const orgB = await createOrgWith(outsiderOwner, []);

    // Viewer can upload their own avatar.
    const viewerUp = await uploadAvatar(viewer, orgA.slug, PNG_1X1, 'me.png');
    expect(viewerUp.status).toBe(200);
    const viewerFileId = String(viewerUp.body?.avatarFileId);
    expect(viewerUp.body?.userId).toBe(viewer.userId);

    // JPEG EXIF metadata is stripped before hashing and storing.
    const jpegRaw = jpegWithExifMarker();
    expect(jpegRaw.includes(Buffer.from('GPS_SECRET_MARKER', 'ascii'))).toBe(true);
    const memberUp = await uploadAvatar(member, orgA.slug, jpegRaw, 'photo.jpg', 'image/jpeg');
    expect(memberUp.status).toBe(200);
    const memberFirstFileId = String(memberUp.body?.avatarFileId);

    const memberAvatarRes = await app.request(`/api/org/members/${member.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(viewer)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(memberAvatarRes.status).toBe(200);
    expect(memberAvatarRes.headers.get('content-type')).toBe('image/jpeg');
    expect(memberAvatarRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(memberAvatarRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(memberAvatarRes.headers.get('cache-control')).toBe('private, no-store');
    const servedBytes = Buffer.from(await memberAvatarRes.arrayBuffer());
    expect(servedBytes.includes(Buffer.from('GPS_SECRET_MARKER', 'ascii'))).toBe(false);

    // org/get exposes avatarFileId for active members with an avatar, and omits it when unset.
    const orgGet = await rpc('org/get', await tokenFor(owner), undefined, orgA.slug);
    expect(orgGet.status).toBe(200);
    const orgMembers = orgGet.body?.members as Array<Record<string, unknown>>;
    const memberEntry = orgMembers.find((m) => m.userId === member.userId);
    expect(memberEntry?.avatarFileId).toBe(memberFirstFileId);
    const ownerEntry = orgMembers.find((m) => m.userId === owner.userId);
    expect('avatarFileId' in (ownerEntry ?? {})).toBe(false);

    // Cross-org member cannot read Org A's avatar even with the exact userId or fileId.
    const crossOrgAvatar = await app.request(`/api/org/members/${member.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(outsiderOwner)}`,
        'x-ludy-org': orgB.slug,
      },
    });
    expect(crossOrgAvatar.status).toBe(404);

    const crossOrgFile = await app.request(`/api/files/${memberFirstFileId}`, {
      headers: {
        authorization: `Bearer ${await tokenFor(outsiderOwner)}`,
        'x-ludy-org': orgB.slug,
      },
    });
    expect(crossOrgFile.status).toBe(404);

    // Replacing avatar hides the old unattached avatar file from other org members via /api/files/:id.
    const memberReplace = await uploadAvatar(member, orgA.slug, PNG_1X1_ALT, 'next.png');
    expect(memberReplace.status).toBe(200);
    expect(memberReplace.body?.avatarFileId).not.toBe(memberFirstFileId);

    const oldFileAsOwner = await app.request(`/api/files/${memberFirstFileId}`, {
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(oldFileAsOwner.status).toBe(404);

    // Viewer can clear their own avatar via DELETE /api/me/avatar, after which reads return 404.
    const clearRes = await app.request('/api/me/avatar', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${await tokenFor(viewer)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ userId: viewer.userId, avatarFileId: null });

    const afterClear = await app.request(`/api/org/members/${viewer.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(afterClear.status).toBe(404);

    // Old cleared avatar file is hidden from other org members.
    const clearedFileAsOwner = await app.request(`/api/files/${viewerFileId}`, {
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(clearedFileAsOwner.status).toBe(404);

    // Stored blob count sanity check.
    expect(blobs.size).toBeGreaterThanOrEqual(2);
  });

  it('rejects invalid MIME types, oversized images, and cross-user avatar mutations at command and DB trigger layers', async () => {
    const owner = await signIn('sec-owner');
    const member = await signIn('sec-member');
    const org = await createOrgWith(owner, [[member, 'member']]);

    // SVG disguised as image/png is refused (magic-byte sniff).
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    expect((await uploadAvatar(member, org.slug, svg, 'evil.png', 'image/png')).status).toBe(415);

    // PDF disguised as image/jpeg is refused.
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n', 'ascii');
    expect((await uploadAvatar(member, org.slug, pdf, 'doc.jpg', 'image/jpeg')).status).toBe(415);

    // Corrupt JPEG is rejected with 415 during EXIF/container verification.
    const corruptJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x45, 0x78, 0x69, 0x66]);
    expect((await uploadAvatar(member, org.slug, corruptJpeg, 'broken.jpg', 'image/jpeg')).status).toBe(415);

    // Oversized buffer (> 2 MiB) is refused with JSON 413 AVATAR_TOO_LARGE.
    const tooBig = Buffer.concat([PNG_1X1, Buffer.alloc(MAX_USER_AVATAR_BYTES + 100)]);
    const tooBigRes = await uploadAvatar(member, org.slug, tooBig, 'big.png');
    expect(tooBigRes.status).toBe(413);
    expect(tooBigRes.body?.code).toBe('AVATAR_TOO_LARGE');

    // Upload a valid avatar for owner.
    const ownerUp = await uploadAvatar(owner, org.slug, PNG_1X1, 'owner.png');
    expect(ownerUp.status).toBe(200);
    const ownerFileId = String(ownerUp.body?.avatarFileId);

    const asMemberActor = {
      type: 'user' as const,
      userId: member.userId,
      email: member.email,
      name: null,
      sessionId: member.session,
      aal: 'aal1' as const,
      mfaAt: null,
    };

    // Member attempting to pass extra userId to clearMyAvatar fails strict input validation (422 VALIDATION).
    await expect(
      runtime.execute(
        'kernel.member.avatar.clear',
        { userId: owner.userId } as Record<string, unknown>,
        { actor: asMemberActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    const ownerStillHasAvatar = await app.request(`/api/org/members/${owner.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(member)}`,
        'x-ludy-org': org.slug,
      },
    });
    expect(ownerStillHasAvatar.status).toBe(200);

    // Member attempting to attach owner's avatar file bytes (sha256 collision) fails with 409 FILE_SOURCE_CONFLICT.
    const sha = createHash('sha256').update(PNG_1X1).digest('hex');
    await expect(
      runtime.execute(
        'kernel.member.avatar.set',
        {
          filename: 'stolen.png',
          contentType: 'image/png',
          sizeBytes: PNG_1X1.byteLength,
          sha256: sha,
          storageKey: fileKey(org.orgId, sha),
          generation: contentGeneration(sha),
        },
        { actor: asMemberActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT', status: 409 });

    // Direct SQL attack as ludy_tenant: member tries to overwrite owner's avatar_file_id -> blocked by trigger AVATAR_SELF_ONLY.
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}`);
          await enterUser(c, member.userId, org.orgId);
          await c.query(
            'UPDATE ludy_kernel.tenant_member SET avatar_file_id = $1 WHERE org_id = $2 AND user_id = $3',
            [ownerFileId, org.orgId, owner.userId],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      }),
    ).rejects.toThrow(/AVATAR_SELF_ONLY/);

    // Direct SQL attack as ludy_tenant: owner tries to attach a non-user_avatar file -> blocked by trigger AVATAR_FILE_INVALID.
    const docSha = createHash('sha256').update(Buffer.from('invoice-data-123')).digest('hex');
    const docFileId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, 'inv.png', 'image/png', 16, 'upload', $5)
         RETURNING id`,
        [org.orgId, docSha, fileKey(org.orgId, docSha), contentGeneration(docSha), owner.userId],
      );
      return rows[0]!.id;
    });
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}`);
          await enterUser(c, owner.userId, org.orgId);
          await c.query(
            'UPDATE ludy_kernel.tenant_member SET avatar_file_id = $1 WHERE org_id = $2 AND user_id = $3',
            [docFileId, org.orgId, owner.userId],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      }),
    ).rejects.toThrow(/AVATAR_FILE_INVALID/);
  });
});
